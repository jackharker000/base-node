// Store-and-forward against a mock cloud that drops, duplicates (lost ack), delays, and
// rejects poison. Proves: no loss and no duplicates across outages; resume after restart;
// poison isolation.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database as DB } from 'better-sqlite3';
import { openDatabase } from '../src/db/database';
import { Store, type QueuedFix } from '../src/ingest/store';
import { Ingestor } from '../src/ingest/ingest';
import { SequenceTracker } from '../src/ingest/sequence';
import { Forwarder } from '../src/forward/forwarder';
import type { CloudClient, PostResult } from '../src/forward/cloudClient';
import type { DecodedUplinkFrame } from '../src/contract/serial';
import { createLogger } from '../src/log';

const log = createLogger('test', 'error');

type Behavior = 'ok' | 'outage' | 'lost-ack' | 'poison';

function key(f: { node_id: number; seq: number }): string {
  return `${f.node_id}:${f.seq}`;
}

/** Mock cloud with an idempotent store (a Set), so duplicate deliveries can't create
 *  duplicate rows. `deliveries` counts every record received (incl. resends). */
class MockCloud implements CloudClient {
  readonly stored = new Set<string>();
  deliveries = 0;
  calls = 0;
  script: Behavior[] = [];
  defaultBehavior: Behavior = 'ok';
  poisonKeys = new Set<string>();

  private behaviorFor(): Behavior {
    const b = this.calls < this.script.length ? this.script[this.calls] : this.defaultBehavior;
    this.calls++;
    return b;
  }

  async postFixes(batch: QueuedFix[]): Promise<PostResult> {
    const b = this.behaviorFor();
    if (b === 'outage') return { ok: false, retryable: true };

    if (b === 'poison') {
      const badIds = batch.filter((f) => this.poisonKeys.has(key(f))).map((f) => f.id);
      for (const f of batch) if (!this.poisonKeys.has(key(f))) this.persist(f);
      if (badIds.length > 0) return { ok: false, retryable: false, badIds };
      return { ok: true };
    }

    // ok or lost-ack: persist (idempotently) then maybe withhold the ack.
    for (const f of batch) this.persist(f);
    if (b === 'lost-ack') return { ok: false, retryable: true };
    return { ok: true };
  }

  async fetchConfig(): Promise<never> {
    throw new Error('not used');
  }

  private persist(f: QueuedFix): void {
    this.deliveries++;
    this.stored.add(key(f));
  }

  hasDuplicates(): boolean {
    return this.deliveries > this.stored.size;
  }
}

function frame(nodeId: number, sequence: number): DecodedUplinkFrame {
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
    rx_time_ms: 1700000000250 + sequence,
  };
}

describe('store-and-forward', () => {
  let db: DB;
  let store: Store;
  let ingest: Ingestor;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    ingest = new Ingestor(store, new SequenceTracker(), { defaultRaceId: 1 });
  });
  afterEach(() => db.close());

  function ingestN(n: number, nodeId = 42): void {
    for (let i = 0; i < n; i++) ingest.ingestUplink(frame(nodeId, 1000 + i));
  }

  it('delivers everything with no loss across a long outage', async () => {
    ingestN(50);
    const cloud = new MockCloud();
    // 5 cycles of outage, then success.
    cloud.script = ['outage', 'outage', 'outage', 'outage', 'outage'];
    const fwd = new Forwarder(store, cloud, { batchSize: 20, intervalMs: 1, maxAttempts: 12 }, log);

    // Drive cycles; the first 5 fail (data stays queued), then it drains.
    for (let i = 0; i < 20 && store.queueDepth() > 0; i++) await fwd.runOnce();

    expect(store.queueDepth()).toBe(0);
    expect(store.syncedCount()).toBe(50);
    expect(cloud.stored.size).toBe(50); // every (node,seq) delivered
    expect(store.deadCount()).toBe(0); // an outage must never dead-letter
  });

  it('does not duplicate when acks are lost (cloud idempotent)', async () => {
    ingestN(30);
    const cloud = new MockCloud();
    // First two batches are persisted by the cloud but the ack is lost -> the forwarder
    // resends them; the cloud must not store duplicates.
    cloud.script = ['lost-ack', 'lost-ack'];
    const fwd = new Forwarder(store, cloud, { batchSize: 10, intervalMs: 1, maxAttempts: 12 }, log);

    for (let i = 0; i < 30 && store.queueDepth() > 0; i++) await fwd.runOnce();

    expect(store.queueDepth()).toBe(0);
    expect(store.syncedCount()).toBe(30);
    expect(cloud.stored.size).toBe(30); // exactly once each
    expect(cloud.hasDuplicates()).toBe(true); // resends DID happen...
    expect(cloud.stored.size).toBe(30); // ...but the cloud store is still dup-free
  });

  it('never marks a fix synced before the cloud has it', async () => {
    ingestN(10);
    const cloud = new MockCloud();
    cloud.script = ['outage'];
    const fwd = new Forwarder(store, cloud, { batchSize: 10, intervalMs: 1, maxAttempts: 12 }, log);
    await fwd.runOnce(); // outage
    expect(store.syncedCount()).toBe(0); // nothing acked -> nothing synced
    expect(cloud.stored.size).toBe(0);
    await fwd.runOnce(); // now ok
    expect(store.syncedCount()).toBe(10);
  });

  it('resumes after a restart, losing nothing', async () => {
    ingestN(40);
    const cloud = new MockCloud();
    cloud.script = ['ok']; // first batch (20) ok, then we "restart"
    const fwd1 = new Forwarder(store, cloud, { batchSize: 20, intervalMs: 1, maxAttempts: 12 }, log);
    await fwd1.runOnce();
    expect(store.syncedCount()).toBe(20);
    expect(store.queueDepth()).toBe(20);

    // Restart: brand-new forwarder over the SAME authoritative store.
    const fwd2 = new Forwarder(store, cloud, { batchSize: 20, intervalMs: 1, maxAttempts: 12 }, log);
    await fwd2.flush();
    expect(store.queueDepth()).toBe(0);
    expect(store.syncedCount()).toBe(40);
    expect(cloud.stored.size).toBe(40);
  });

  it('dead-letters poison records and keeps the good ones', async () => {
    ingestN(10);
    const cloud = new MockCloud();
    cloud.defaultBehavior = 'poison';
    cloud.poisonKeys.add('42:1003'); // one malformed record
    const fwd = new Forwarder(store, cloud, { batchSize: 10, intervalMs: 1, maxAttempts: 12 }, log);

    await fwd.flush();

    expect(store.deadCount()).toBe(1);
    expect(store.syncedCount()).toBe(9);
    expect(store.queueDepth()).toBe(0);
    expect(cloud.stored.has('42:1003')).toBe(false); // poison never stored
    expect(cloud.stored.size).toBe(9);
  });

  it('isolates a poison record even when the cloud cannot identify it', async () => {
    ingestN(5);
    // A cloud that rejects the whole batch as permanent (no badIds) when it contains the
    // poison record, but accepts single good records.
    const poison = '42:1002';
    let calls = 0;
    const cloud: CloudClient = {
      async postFixes(batch: QueuedFix[]): Promise<PostResult> {
        calls++;
        const hasPoison = batch.some((f) => key(f) === poison);
        if (batch.length > 1 && hasPoison) return { ok: false, retryable: false }; // no badIds
        if (batch.length === 1 && hasPoison) return { ok: false, retryable: false };
        return { ok: true };
      },
      async fetchConfig() {
        throw new Error('unused');
      },
    };
    const fwd = new Forwarder(store, cloud, { batchSize: 5, intervalMs: 1, maxAttempts: 12 }, log);
    await fwd.flush();

    expect(store.deadCount()).toBe(1); // only the poison record
    expect(store.syncedCount()).toBe(4); // the rest delivered
    expect(store.queueDepth()).toBe(0);
    expect(calls).toBeGreaterThan(1); // it split the batch to isolate the poison
  });
});
