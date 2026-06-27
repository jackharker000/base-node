// Cloud interface (mockable). The real client POSTs fix batches and pulls config over an
// outbound HTTPS connection authenticated with a signed, rotatable API key — ideally
// through a Cloudflare Tunnel (no inbound ports; see docs/pi-setup.md).
import { createHmac } from 'node:crypto';
import type { QueuedFix } from '../ingest/store';

export interface CloudFix {
  node_id: number;
  seq: number;
  ts: number;
  lat: number;
  lon: number;
  sog: number | null;
  cog: number | null;
  battery_mv: number | null;
  rssi: number | null;
  snr: number | null;
  flags: number;
  gps_time: number | null;
  race_id: number | null;
  boat_id: number | null;
}

export function toCloudFix(f: QueuedFix): CloudFix {
  return {
    node_id: f.node_id,
    seq: f.seq,
    ts: f.ts,
    lat: f.lat,
    lon: f.lon,
    sog: f.sog,
    cog: f.cog,
    battery_mv: f.battery_mv,
    rssi: f.rssi,
    snr: f.snr,
    flags: f.flags,
    gps_time: f.gps_time,
    race_id: f.race_id,
    boat_id: f.boat_id,
  };
}

// Result of forwarding a batch. The cloud ingest is idempotent on (node_id, seq).
export type PostResult =
  | { ok: true }
  | { ok: false; retryable: boolean; badIds?: number[] };

export interface CloudSlotEntry {
  node_id: number;
  slot: number;
}

export interface CloudConfig {
  config_version: number;
  race_id: number | null;
  course_id: number | null;
  name: string | null;
  state: string;
  armed: boolean;
  frame_epoch_ms: number | null;
  slot_count: number | null;
  toa_ms: number | null;
  guard_ms: number | null;
  slot_map: CloudSlotEntry[];
}

export type ConfigResult =
  | { ok: true; changed: false }
  | { ok: true; changed: true; config: CloudConfig }
  | { ok: false };

export interface CloudClient {
  postFixes(batch: QueuedFix[]): Promise<PostResult>;
  fetchConfig(sinceVersion: number): Promise<ConfigResult>;
}

export interface HttpCloudOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export class HttpCloudClient implements CloudClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpCloudOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private headers(body: string): Record<string, string> {
    // Rotatable API key as a bearer token, plus an HMAC signature of the body so the
    // cloud can verify integrity and authenticity. Rotate by swapping SRT_CLOUD_API_KEY.
    const sig = createHmac('sha256', this.apiKey).update(body).digest('hex');
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.apiKey}`,
      'x-srt-signature': sig,
    };
  }

  async postFixes(batch: QueuedFix[]): Promise<PostResult> {
    const body = JSON.stringify({ fixes: batch.map(toCloudFix) });
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/v1/fixes`, {
        method: 'POST',
        headers: this.headers(body),
        body,
      });
      if (res.ok) return { ok: true };
      // 4xx (except 429) is a permanent rejection — try to read which records are poison.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        let badIds: number[] | undefined;
        try {
          const j = (await res.json()) as { bad_ids?: number[] };
          badIds = j.bad_ids;
        } catch {
          badIds = undefined;
        }
        return { ok: false, retryable: false, badIds };
      }
      return { ok: false, retryable: true }; // 5xx / 429
    } catch {
      return { ok: false, retryable: true }; // network error / outage
    }
  }

  async fetchConfig(sinceVersion: number): Promise<ConfigResult> {
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/api/v1/config?since=${sinceVersion}`,
        { method: 'GET', headers: { authorization: `Bearer ${this.apiKey}` } },
      );
      if (res.status === 304) return { ok: true, changed: false };
      if (!res.ok) return { ok: false };
      const config = (await res.json()) as CloudConfig;
      if (config.config_version <= sinceVersion) return { ok: true, changed: false };
      return { ok: true, changed: true, config };
    } catch {
      return { ok: false };
    }
  }
}
