// Store-and-forward. The local DB is authoritative; this drains the queue to the cloud.
//
// Safety contract (matches the system design: a dropped cell signal only DELAYS the
// cloud, never loses or duplicates data):
//   * No loss: transient failures (network, 5xx, 429, auth) are retried FOREVER. Records
//     stay queued in WAL and resume after any outage or restart. They are never dropped.
//   * No duplicates: a record is marked synced ONLY after the cloud acks it. The cloud
//     ingest is idempotent on (node_id, seq), so resends after a lost ack do not duplicate.
//   * Poison isolation: only records the cloud PERMANENTLY rejects (HTTP 400/422) are
//     dead-lettered, and a bad record is isolated by per-record submission so it can never
//     take healthy records down with it.
import { backoffMs, type BackoffOptions } from './backoff';
import type { CloudClient } from './cloudClient';
import type { Store } from '../ingest/store';
import type { Logger } from '../log';

export interface ForwarderOptions {
  batchSize: number;
  intervalMs: number;
  maxAttempts: number; // observability threshold (queue "stuck" warning), NOT a drop limit
  backoff?: BackoffOptions;
  onCloudState?: (reachable: boolean) => void;
}

export interface CycleResult {
  fetched: number;
  synced: number;
  retried: number;
  deadLettered: number;
  failure: boolean;
}

const IDLE: CycleResult = { fetched: 0, synced: 0, retried: 0, deadLettered: 0, failure: false };

export class Forwarder {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private consecutiveFailures = 0;

  constructor(
    private readonly store: Store,
    private readonly cloud: CloudClient,
    private readonly opts: ForwarderOptions,
    private readonly log: Logger,
  ) {}

  async runOnce(): Promise<CycleResult> {
    const batch = this.store.nextUnsyncedBatch(this.opts.batchSize);
    if (batch.length === 0) return { ...IDLE };

    const res = await this.cloud.postFixes(batch);
    const ids = batch.map((f) => f.id);

    if (res.ok) {
      this.store.markSynced(ids);
      return { fetched: batch.length, synced: batch.length, retried: 0, deadLettered: 0, failure: false };
    }

    if (res.retryable) {
      // Outage / transient: keep everything queued and retry. NEVER drop.
      this.store.bumpAttempts(ids);
      return { fetched: batch.length, synced: 0, retried: batch.length, deadLettered: 0, failure: true };
    }

    // Permanent rejection (poison).
    if (res.badIds && res.badIds.length > 0) {
      this.store.markDead(res.badIds);
      const restIds = ids.filter((id) => !res.badIds!.includes(id));
      this.store.bumpAttempts(restIds); // re-try the good ones next cycle, minus the poison
      this.log.warn('dead-lettered poison records', { count: res.badIds.length });
      return { fetched: batch.length, synced: 0, retried: restIds.length, deadLettered: res.badIds.length, failure: true };
    }

    // Permanent rejection without identified records: isolate by submitting one at a time
    // so a single bad record cannot dead-letter healthy neighbours.
    if (batch.length === 1) {
      this.store.markDead(ids);
      this.log.warn('dead-lettered poison record', { id: ids[0] });
      return { fetched: 1, synced: 0, retried: 0, deadLettered: 1, failure: true };
    }
    let synced = 0;
    let dead = 0;
    let retried = 0;
    for (const f of batch) {
      const r = await this.cloud.postFixes([f]);
      if (r.ok) {
        this.store.markSynced([f.id]);
        synced++;
      } else if (!r.retryable) {
        this.store.markDead([f.id]);
        dead++;
      } else {
        this.store.bumpAttempts([f.id]);
        retried++;
      }
    }
    if (dead > 0) this.log.warn('dead-lettered poison records (isolated)', { count: dead });
    return { fetched: batch.length, synced, retried, deadLettered: dead, failure: dead > 0 || retried > 0 };
  }

  /** Drain until the queue is empty or no further progress is possible right now. */
  async flush(maxCycles = 10000): Promise<void> {
    for (let i = 0; i < maxCycles; i++) {
      const r = await this.runOnce();
      if (r.fetched === 0) return; // queue empty
      if (r.synced === 0 && r.deadLettered === 0) return; // outage: cannot progress now
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async (): Promise<void> => {
      if (!this.running) return;
      let result: CycleResult;
      try {
        result = await this.runOnce();
      } catch (e) {
        this.log.error('forward cycle error', { err: String(e) });
        result = { ...IDLE, failure: true };
      }
      let delay = this.opts.intervalMs;
      if (result.failure) {
        this.consecutiveFailures++;
        delay = backoffMs(this.consecutiveFailures, this.opts.backoff);
        // A pure transient failure (nothing synced, nothing dead-lettered) => unreachable.
        if (result.synced === 0 && result.deadLettered === 0) this.opts.onCloudState?.(false);
      } else {
        this.consecutiveFailures = 0;
      }
      if (result.synced > 0) this.opts.onCloudState?.(true);
      if (result.synced > 0 || result.deadLettered > 0) {
        this.log.info('forwarded batch', {
          synced: result.synced,
          deadLettered: result.deadLettered,
          queueDepth: this.store.queueDepth(),
        });
      }
      const stuck = this.store.nextUnsyncedBatch(1)[0];
      if (stuck && stuck.sync_attempts >= this.opts.maxAttempts) {
        this.log.warn('forward queue lagging', {
          queueDepth: this.store.queueDepth(),
          oldestAttempts: stuck.sync_attempts,
        });
      }
      this.timer = setTimeout(tick, delay);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  get consecutiveFailureCount(): number {
    return this.consecutiveFailures;
  }
}
