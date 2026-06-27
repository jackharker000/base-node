// Downlink: pulling config emits the right serial control frames; an unchanged version is
// a no-op; and while offline the cached config is re-applied so the beacon stays correct.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database as DB } from 'better-sqlite3';
import { openDatabase } from '../src/db/database';
import { Store } from '../src/ingest/store';
import { Downlinker, type ControlSender } from '../src/downlink/downlink';
import type { CloudClient, CloudConfig, ConfigResult, PostResult } from '../src/forward/cloudClient';
import {
  encodeSetArmed,
  encodeSetEpoch,
  encodeSetSlotMap,
  encodeSetTiming,
} from '../src/contract/serial';
import { bytesEqual } from '../src/contract/bytes';
import { createLogger } from '../src/log';

const log = createLogger('test', 'error');

const CONFIG: CloudConfig = {
  config_version: 5,
  race_id: 1,
  course_id: 2,
  name: 'Race 1',
  state: 'armed',
  armed: true,
  frame_epoch_ms: 1751000000000,
  slot_count: 50,
  toa_ms: 57,
  guard_ms: 20,
  slot_map: [
    { node_id: 7, slot: 0 },
    { node_id: 12, slot: 5 },
    { node_id: 99, slot: 49 },
  ],
};

class CollectingSender implements ControlSender {
  frames: Uint8Array[] = [];
  send(frame: Uint8Array): void {
    this.frames.push(frame);
  }
  has(expected: Uint8Array): boolean {
    return this.frames.some((f) => bytesEqual(f, expected));
  }
  clear(): void {
    this.frames = [];
  }
}

class ScriptedCloud implements CloudClient {
  results: ConfigResult[] = [];
  i = 0;
  async postFixes(): Promise<PostResult> {
    return { ok: true };
  }
  async fetchConfig(): Promise<ConfigResult> {
    const r = this.i < this.results.length ? this.results[this.i] : { ok: false as const };
    this.i++;
    return r;
  }
}

describe('Downlinker', () => {
  let db: DB;
  let store: Store;
  let sender: CollectingSender;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    sender = new CollectingSender();
  });
  afterEach(() => db.close());

  it('emits SET_TIMING, SET_EPOCH, SET_SLOTMAP and SET_ARMED for new config', async () => {
    const cloud = new ScriptedCloud();
    cloud.results = [{ ok: true, changed: true, config: CONFIG }];
    const dl = new Downlinker(store, cloud, sender, log, { intervalMs: 1000 });

    const r = await dl.pollOnce();
    expect(r.changed).toBe(true);
    expect(sender.has(encodeSetTiming(50, 57, 20))).toBe(true);
    expect(sender.has(encodeSetEpoch(1751000000000))).toBe(true);
    expect(sender.has(encodeSetSlotMap(CONFIG.slot_map))).toBe(true);
    expect(sender.has(encodeSetArmed(true))).toBe(true);

    // cached locally
    expect(store.getCursor('downlink_config_version')).toBe(5);
    const race = store.getRaceConfig(1);
    expect(race?.frame_epoch_ms).toBe(1751000000000);
    expect(race?.armed).toBe(1);
  });

  it('does nothing when the cloud reports no change', async () => {
    const cloud = new ScriptedCloud();
    cloud.results = [
      { ok: true, changed: true, config: CONFIG },
      { ok: true, changed: false },
    ];
    const dl = new Downlinker(store, cloud, sender, log, { intervalMs: 1000 });
    await dl.pollOnce();
    sender.clear();
    const r = await dl.pollOnce();
    expect(r.changed).toBe(false);
    expect(sender.frames).toHaveLength(0);
  });

  it('re-applies cached config while offline so the beacon stays correct', async () => {
    const cloud = new ScriptedCloud();
    cloud.results = [
      { ok: true, changed: true, config: CONFIG }, // first: get config
      { ok: false }, // then: cloud unreachable
    ];
    const dl = new Downlinker(store, cloud, sender, log, { intervalMs: 1000 });
    await dl.pollOnce(); // applies config
    sender.clear();

    const r = await dl.pollOnce(); // offline
    expect(r.online).toBe(false);
    // The ESP32 is still fed the last-known-good config.
    expect(sender.has(encodeSetSlotMap(CONFIG.slot_map))).toBe(true);
    expect(sender.has(encodeSetArmed(true))).toBe(true);
  });
});
