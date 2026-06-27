// End-to-end ingest: schema applied to an in-memory SQLite DB, idempotent upsert on
// (node_id, seq), and seq-wrap handled correctly (including across a simulated restart).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database as DB } from 'better-sqlite3';
import { openDatabase } from '../src/db/database';
import { Store } from '../src/ingest/store';
import { Ingestor } from '../src/ingest/ingest';
import { SequenceTracker } from '../src/ingest/sequence';
import type { DecodedUplinkFrame } from '../src/contract/serial';

function frame(nodeId: number, sequence: number, over: Partial<DecodedUplinkFrame> = {}): DecodedUplinkFrame {
  return {
    version: 1,
    node_id: nodeId,
    sequence,
    latitude_e7: -368500000,
    longitude_e7: 1747633000,
    speed_cms: 515,
    course_cdeg: 12345,
    battery_mv: 3987,
    gps_time: 1700000000,
    subsec_ms: 250,
    flags: 1,
    rssi_dbm: -91,
    snr_cdb: 925,
    rx_time_ms: 1700000000250,
    ...over,
  };
}

describe('ingest + idempotent upsert', () => {
  let db: DB;
  let store: Store;
  let ingest: Ingestor;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    ingest = new Ingestor(store, new SequenceTracker(), { defaultRaceId: 7 });
  });
  afterEach(() => db.close());

  it('inserts a new fix and queues it for forwarding', () => {
    const r = ingest.ingestUplink(frame(42, 1000));
    expect(r.inserted).toBe(true);
    expect(store.queueDepth()).toBe(1);
    expect(store.totalCount()).toBe(1);
  });

  it('is idempotent: a retransmit of the same packet is dropped, not duplicated', () => {
    expect(ingest.ingestUplink(frame(42, 1000)).inserted).toBe(true);
    expect(ingest.ingestUplink(frame(42, 1001)).inserted).toBe(true);
    // retransmit of 1000 after advancing
    const dup = ingest.ingestUplink(frame(42, 1000));
    expect(dup.inserted).toBe(false);
    expect(store.totalCount()).toBe(2);
    expect(store.queueDepth()).toBe(2);
  });

  it('stores distinct rows across a seq wrap (no collision, no loss)', () => {
    ingest.ingestUplink(frame(42, 65534));
    ingest.ingestUplink(frame(42, 65535));
    ingest.ingestUplink(frame(42, 0)); // wrap -> extended 65536
    ingest.ingestUplink(frame(42, 1)); // extended 65537
    expect(store.totalCount()).toBe(4);
    const seqs = (db.prepare('SELECT seq FROM fixes WHERE node_id = 42 ORDER BY seq').all() as Array<{ seq: number }>).map((r) => r.seq);
    expect(seqs).toEqual([65534, 65535, 65536, 65537]);
  });

  it('keeps extended seq monotonic across a restart (re-seeds from DB)', () => {
    ingest.ingestUplink(frame(42, 65534));
    ingest.ingestUplink(frame(42, 65535));
    // Simulate a process restart: brand-new tracker + ingestor over the SAME db.
    const ingest2 = new Ingestor(store, new SequenceTracker(), { defaultRaceId: 7 });
    const r = ingest2.ingestUplink(frame(42, 0)); // must become 65536, not collide with nothing
    expect(r.inserted).toBe(true);
    const row = db.prepare('SELECT seq FROM fixes WHERE node_id = 42 AND seq = 65536').get();
    expect(row).toBeTruthy();
  });

  it('updates node last-heard and counts packets only for new rows', () => {
    ingest.ingestUplink(frame(42, 1000, { rssi_dbm: -80 }));
    ingest.ingestUplink(frame(42, 1000, { rssi_dbm: -70 })); // duplicate
    const node = db.prepare('SELECT * FROM nodes WHERE node_id = 42').get() as {
      packets: number;
      last_rssi: number;
    };
    expect(node.packets).toBe(1); // duplicate did not increment
    expect(node.last_rssi).toBe(-70); // but last-heard still refreshed
  });

  it('tracks nodes independently', () => {
    ingest.ingestUplink(frame(1, 10));
    ingest.ingestUplink(frame(2, 65535));
    ingest.ingestUplink(frame(2, 0));
    expect(store.totalCount()).toBe(3);
  });
});
