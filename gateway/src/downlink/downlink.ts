// Downlink: pull race/slot config from the cloud, cache it locally, and push the matching
// control commands to the ESP32 over serial so its beacon stays correct EVEN OFFLINE.
// When the cloud is unreachable we re-apply the cached config, so a cell dropout (or an
// ESP32 reboot) never desyncs the fleet.
import {
  encodeSetArmed,
  encodeSetEpoch,
  encodeSetSlotMap,
  encodeSetTiming,
} from '../contract/serial';
import type { CloudClient, CloudConfig } from '../forward/cloudClient';
import type { Store } from '../ingest/store';
import type { Logger } from '../log';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ControlSender {
  send(frame: Uint8Array): void;
}

export interface DownlinkOptions {
  intervalMs: number;
  cachePath?: string; // persist last config so it survives a gateway restart while offline
  onCloudState?: (reachable: boolean) => void;
}

export interface PollResult {
  changed: boolean;
  online: boolean;
}

export class Downlinker {
  private last: CloudConfig | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly cloud: CloudClient,
    private readonly sender: ControlSender,
    private readonly log: Logger,
    private readonly opts: DownlinkOptions,
  ) {
    if (opts.cachePath && existsSync(opts.cachePath)) {
      try {
        this.last = JSON.parse(readFileSync(opts.cachePath, 'utf8')) as CloudConfig;
      } catch (e) {
        this.log.warn('failed to read downlink cache', { err: String(e) });
      }
    }
  }

  async pollOnce(): Promise<PollResult> {
    const since = this.store.getCursor('downlink_config_version');
    const res = await this.cloud.fetchConfig(since);

    if (!res.ok) {
      // Offline: keep the ESP32 fed from cache so the beacon stays correct.
      this.opts.onCloudState?.(false);
      this.reapplyCached();
      return { changed: false, online: false };
    }
    this.opts.onCloudState?.(true);
    if (!res.changed) {
      return { changed: false, online: true };
    }

    this.applyConfig(res.config, true);
    this.log.info('downlink config applied', {
      config_version: res.config.config_version,
      race_id: res.config.race_id,
      armed: res.config.armed,
      assignments: res.config.slot_map.length,
    });
    return { changed: true, online: true };
  }

  private applyConfig(cfg: CloudConfig, persist: boolean): void {
    this.last = cfg;
    if (persist && this.opts.cachePath) {
      try {
        mkdirSync(dirname(this.opts.cachePath), { recursive: true });
        writeFileSync(this.opts.cachePath, JSON.stringify(cfg));
      } catch (e) {
        this.log.warn('failed to persist downlink cache', { err: String(e) });
      }
    }
    if (cfg.race_id !== null) {
      this.store.upsertRaceConfig({
        race_id: cfg.race_id,
        course_id: cfg.course_id,
        name: cfg.name,
        state: cfg.state,
        frame_epoch_ms: cfg.frame_epoch_ms,
        slot_count: cfg.slot_count,
        toa_ms: cfg.toa_ms,
        guard_ms: cfg.guard_ms,
        armed: cfg.armed ? 1 : 0,
        config_version: cfg.config_version,
      });
    }
    this.emitControl(cfg);
    this.store.setCursor('downlink_config_version', cfg.config_version);
  }

  private reapplyCached(): void {
    if (this.last) this.emitControl(this.last);
  }

  // Order: configure timing/epoch/slot map first, then (dis)arm.
  private emitControl(cfg: CloudConfig): void {
    if (cfg.slot_count !== null && cfg.toa_ms !== null && cfg.guard_ms !== null) {
      this.sender.send(encodeSetTiming(cfg.slot_count, cfg.toa_ms, cfg.guard_ms));
    }
    if (cfg.frame_epoch_ms !== null) {
      this.sender.send(encodeSetEpoch(cfg.frame_epoch_ms));
    }
    this.sender.send(encodeSetSlotMap(cfg.slot_map));
    this.sender.send(encodeSetArmed(cfg.armed));
  }

  start(): void {
    this.stopped = false;
    const tick = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await this.pollOnce();
      } catch (e) {
        this.log.error('downlink poll error', { err: String(e) });
      }
      this.timer = setTimeout(tick, this.opts.intervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
