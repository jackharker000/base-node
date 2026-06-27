// Observability: ingest rate, per-node last-heard, queue depth / uplink lag, cloud
// reachability, disk, and the last ESP32 health frame. Exposed as a /health endpoint and
// available for structured logging.
import { createServer, type Server } from 'node:http';
import { statfsSync } from 'node:fs';
import type { Store } from '../ingest/store';
import type { Health } from '../contract/serial';
import type { Logger } from '../log';

export interface HealthSnapshot {
  status: 'ok' | 'degraded';
  uptime_s: number;
  serial_connected: boolean;
  cloud_reachable: boolean;
  ingest_rate_hz: number;
  fixes_total: number;
  queue_depth: number;
  synced: number;
  dead_letters: number;
  serial_crc_errors: number;
  disk_free_bytes: number | null;
  nodes: Array<{ node_id: number; last_seen_ms: number | null; last_rssi: number | null; packets: number }>;
  esp32: Health | null;
}

export interface HealthDeps {
  store: Store;
  isSerialConnected: () => boolean;
  serialCrcErrors: () => number;
  dbPath: string;
}

export class HealthMonitor {
  private readonly startedAt = Date.now();
  private readonly rxWindow: number[] = []; // recent uplink arrival times (ms)
  private cloudReachable = false;
  private lastEsp: Health | null = null;
  private readonly windowMs = 10000;

  constructor(
    private readonly deps: HealthDeps,
    private readonly now: () => number = Date.now,
  ) {}

  recordUplink(): void {
    const t = this.now();
    this.rxWindow.push(t);
    this.trim(t);
  }

  setCloudReachable(v: boolean): void {
    this.cloudReachable = v;
  }

  setEspHealth(h: Health): void {
    this.lastEsp = h;
  }

  private trim(t: number): void {
    const cutoff = t - this.windowMs;
    while (this.rxWindow.length > 0 && this.rxWindow[0] < cutoff) this.rxWindow.shift();
  }

  ingestRateHz(): number {
    this.trim(this.now());
    return this.rxWindow.length / (this.windowMs / 1000);
  }

  private diskFree(): number | null {
    try {
      const s = statfsSync(this.deps.dbPath);
      return s.bavail * s.bsize;
    } catch {
      return null;
    }
  }

  snapshot(): HealthSnapshot {
    const serial = this.deps.isSerialConnected();
    const queueDepth = this.deps.store.queueDepth();
    const degraded = !serial || queueDepth > 5000;
    return {
      status: degraded ? 'degraded' : 'ok',
      uptime_s: Math.floor((this.now() - this.startedAt) / 1000),
      serial_connected: serial,
      cloud_reachable: this.cloudReachable,
      ingest_rate_hz: Math.round(this.ingestRateHz() * 100) / 100,
      fixes_total: this.deps.store.totalCount(),
      queue_depth: queueDepth,
      synced: this.deps.store.syncedCount(),
      dead_letters: this.deps.store.deadCount(),
      serial_crc_errors: this.deps.serialCrcErrors(),
      disk_free_bytes: this.diskFree(),
      nodes: this.deps.store.nodeStats().map((n) => ({
        node_id: n.node_id,
        last_seen_ms: n.last_seen_ms,
        last_rssi: n.last_rssi,
        packets: n.packets,
      })),
      esp32: this.lastEsp,
    };
  }
}

export function startHealthServer(monitor: HealthMonitor, port: number, log: Logger): Server {
  const server = createServer((req, res) => {
    if (req.url && req.url.startsWith('/health')) {
      const snap = monitor.snapshot();
      res.writeHead(snap.status === 'ok' ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(snap));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  server.listen(port, () => log.info('health server listening', { port }));
  return server;
}
