import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database as DB } from 'better-sqlite3';
import { openDatabase } from '../src/db/database';
import { Store } from '../src/ingest/store';
import { Ingestor } from '../src/ingest/ingest';
import { SequenceTracker } from '../src/ingest/sequence';
import { HealthMonitor } from '../src/health/health';
import type { DecodedUplinkFrame } from '../src/contract/serial';

function frame(nodeId: number, sequence: number): DecodedUplinkFrame {
  return {
    version: 1, node_id: nodeId, sequence, latitude_e7: -417123456, longitude_e7: 1748765432,
    speed_cms: 532, course_cdeg: 18000, battery_mv: 3987, gps_time: 1751000000, subsec_ms: 750,
    flags: 1, rssi_dbm: -85, snr_cdb: 900, rx_time_ms: 1751000000000 + sequence,
  };
}

describe('HealthMonitor', () => {
  let db: DB;
  let store: Store;
  let ingest: Ingestor;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    ingest = new Ingestor(store, new SequenceTracker(), { defaultRaceId: 1 });
  });
  afterEach(() => db.close());

  it('summarizes ingest, queue, and per-node last-heard', () => {
    let serial = true;
    const health = new HealthMonitor(
      { store, isSerialConnected: () => serial, serialCrcErrors: () => 3, dbPath: '/' },
      () => 100000,
    );
    ingest.ingestUplink(frame(7, 100));
    health.recordUplink();
    ingest.ingestUplink(frame(12, 200));
    health.recordUplink();

    const snap = health.snapshot();
    expect(snap.status).toBe('ok');
    expect(snap.serial_connected).toBe(true);
    expect(snap.fixes_total).toBe(2);
    expect(snap.queue_depth).toBe(2);
    expect(snap.serial_crc_errors).toBe(3);
    expect(snap.nodes.map((n) => n.node_id).sort((a, b) => a - b)).toEqual([7, 12]);

    serial = false;
    expect(health.snapshot().status).toBe('degraded'); // serial down -> degraded
  });

  it('computes ingest rate over a sliding window', () => {
    let t = 0;
    const health = new HealthMonitor(
      { store, isSerialConnected: () => true, serialCrcErrors: () => 0, dbPath: '/' },
      () => t,
    );
    for (let i = 0; i < 5; i++) {
      t = i * 1000; // one uplink per second
      health.recordUplink();
    }
    t = 4000;
    // 5 uplinks within the 10 s window -> 0.5 Hz
    expect(health.ingestRateHz()).toBeCloseTo(0.5, 5);
  });
});
