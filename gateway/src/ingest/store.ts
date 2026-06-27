// The authoritative local store. All writes go here first (WAL), never blocking on the
// network. Idempotent on UNIQUE(node_id, seq); the forward queue is the set of rows with
// synced = 0 AND dead = 0.
import type { Database, Statement } from 'better-sqlite3';

export interface FixRecord {
  node_id: number;
  boat_id: number | null;
  race_id: number | null;
  ts: number;
  lat: number;
  lon: number;
  sog: number | null;
  cog: number | null;
  battery_mv: number | null;
  seq: number; // EXTENDED monotonic sequence (see ingest/sequence.ts)
  rssi: number | null;
  snr: number | null;
  flags: number;
  gps_time: number | null;
}

export interface QueuedFix extends FixRecord {
  id: number;
  sync_attempts: number;
}

export interface InsertResult {
  inserted: boolean;
  id: number | null;
}

export interface RaceConfig {
  race_id: number;
  course_id: number | null;
  name: string | null;
  state: string;
  frame_epoch_ms: number | null;
  slot_count: number | null;
  toa_ms: number | null;
  guard_ms: number | null;
  armed: number;
  config_version: number;
}

export class Store {
  private readonly insertFixStmt: Statement;
  private readonly touchNodeStmt: Statement;
  private readonly nextBatchStmt: Statement;
  private readonly markSyncedStmt: Statement;
  private readonly bumpAttemptsStmt: Statement;
  private readonly markDeadStmt: Statement;
  private readonly queueDepthStmt: Statement;
  private readonly deadCountStmt: Statement;
  private readonly syncedCountStmt: Statement;
  private readonly totalCountStmt: Statement;
  private readonly lastSeqStmt: Statement;
  private readonly getCursorStmt: Statement;
  private readonly setCursorStmt: Statement;
  private readonly upsertRaceStmt: Statement;
  private readonly getRaceStmt: Statement;
  private readonly activeRaceStmt: Statement;
  private readonly nodeStatsStmt: Statement;
  private readonly recentFixesStmt: Statement;
  private readonly recentFixesByRaceStmt: Statement;

  constructor(private readonly db: Database) {
    this.insertFixStmt = db.prepare(`
      INSERT INTO fixes
        (node_id, boat_id, race_id, ts, lat, lon, sog, cog, battery_mv, seq, rssi, snr, flags, gps_time)
      VALUES
        (@node_id, @boat_id, @race_id, @ts, @lat, @lon, @sog, @cog, @battery_mv, @seq, @rssi, @snr, @flags, @gps_time)
      ON CONFLICT (node_id, seq) DO NOTHING
    `);
    this.touchNodeStmt = db.prepare(`
      INSERT INTO nodes (node_id, first_seen_ms, last_seen_ms, last_rssi, last_snr, packets)
      VALUES (@node_id, @ts, @ts, @rssi, @snr, @inc)
      ON CONFLICT (node_id) DO UPDATE SET
        last_seen_ms = MAX(nodes.last_seen_ms, excluded.last_seen_ms),
        last_rssi = excluded.last_rssi,
        last_snr = excluded.last_snr,
        packets = nodes.packets + @inc
    `);
    this.nextBatchStmt = db.prepare(`
      SELECT id, node_id, boat_id, race_id, ts, lat, lon, sog, cog, battery_mv, seq, rssi, snr, flags, gps_time, sync_attempts
      FROM fixes WHERE synced = 0 AND dead = 0 ORDER BY id LIMIT ?
    `);
    this.markSyncedStmt = db.prepare(`UPDATE fixes SET synced = 1 WHERE id = ?`);
    this.bumpAttemptsStmt = db.prepare(`UPDATE fixes SET sync_attempts = sync_attempts + 1 WHERE id = ?`);
    this.markDeadStmt = db.prepare(`UPDATE fixes SET dead = 1 WHERE id = ?`);
    this.queueDepthStmt = db.prepare(`SELECT COUNT(*) AS n FROM fixes WHERE synced = 0 AND dead = 0`);
    this.deadCountStmt = db.prepare(`SELECT COUNT(*) AS n FROM fixes WHERE dead = 1`);
    this.syncedCountStmt = db.prepare(`SELECT COUNT(*) AS n FROM fixes WHERE synced = 1`);
    this.totalCountStmt = db.prepare(`SELECT COUNT(*) AS n FROM fixes`);
    this.lastSeqStmt = db.prepare(`SELECT node_id, MAX(seq) AS ext FROM fixes GROUP BY node_id`);
    this.getCursorStmt = db.prepare(`SELECT value FROM sync_state WHERE key = ?`);
    this.setCursorStmt = db.prepare(`
      INSERT INTO sync_state (key, value, updated_ms) VALUES (@key, @value, @ts)
      ON CONFLICT (key) DO UPDATE SET value = @value, updated_ms = @ts
    `);
    this.upsertRaceStmt = db.prepare(`
      INSERT INTO races (race_id, course_id, name, state, frame_epoch_ms, slot_count, toa_ms, guard_ms, armed, config_version)
      VALUES (@race_id, @course_id, @name, @state, @frame_epoch_ms, @slot_count, @toa_ms, @guard_ms, @armed, @config_version)
      ON CONFLICT (race_id) DO UPDATE SET
        course_id = excluded.course_id, name = excluded.name, state = excluded.state,
        frame_epoch_ms = excluded.frame_epoch_ms, slot_count = excluded.slot_count,
        toa_ms = excluded.toa_ms, guard_ms = excluded.guard_ms, armed = excluded.armed,
        config_version = excluded.config_version
    `);
    this.getRaceStmt = db.prepare(`SELECT * FROM races WHERE race_id = ?`);
    this.activeRaceStmt = db.prepare(`
      SELECT * FROM races WHERE state IN ('armed','racing') ORDER BY config_version DESC LIMIT 1
    `);
    this.nodeStatsStmt = db.prepare(`
      SELECT node_id, boat_id, last_seen_ms, last_rssi, last_snr, packets FROM nodes ORDER BY node_id
    `);
    this.recentFixesStmt = db.prepare(`SELECT * FROM fixes WHERE ts > ? ORDER BY ts LIMIT ?`);
    this.recentFixesByRaceStmt = db.prepare(
      `SELECT * FROM fixes WHERE race_id = ? AND ts > ? ORDER BY ts LIMIT ?`,
    );
  }

  /** Idempotent insert. Always refreshes node last-heard; packet count only on a new row. */
  insertFix(fix: FixRecord): InsertResult {
    const info = this.insertFixStmt.run(fix);
    const inserted = info.changes > 0;
    const id = inserted ? Number(info.lastInsertRowid) : null;
    this.touchNodeStmt.run({
      node_id: fix.node_id,
      ts: fix.ts,
      rssi: fix.rssi,
      snr: fix.snr,
      inc: inserted ? 1 : 0,
    });
    return { inserted, id };
  }

  nextUnsyncedBatch(limit: number): QueuedFix[] {
    return this.nextBatchStmt.all(limit) as QueuedFix[];
  }

  markSynced(ids: number[]): void {
    if (ids.length === 0) return;
    const tx = this.db.transaction((batch: number[]) => {
      for (const id of batch) this.markSyncedStmt.run(id);
    });
    tx(ids);
    const high = Math.max(...ids);
    const current = this.getCursor('uplink_high_water');
    if (high > current) this.setCursor('uplink_high_water', high);
  }

  bumpAttempts(ids: number[]): void {
    const tx = this.db.transaction((batch: number[]) => {
      for (const id of batch) this.bumpAttemptsStmt.run(id);
    });
    tx(ids);
  }

  markDead(ids: number[]): void {
    const tx = this.db.transaction((batch: number[]) => {
      for (const id of batch) this.markDeadStmt.run(id);
    });
    tx(ids);
  }

  queueDepth(): number {
    return (this.queueDepthStmt.get() as { n: number }).n;
  }
  deadCount(): number {
    return (this.deadCountStmt.get() as { n: number }).n;
  }
  syncedCount(): number {
    return (this.syncedCountStmt.get() as { n: number }).n;
  }
  totalCount(): number {
    return (this.totalCountStmt.get() as { n: number }).n;
  }

  /** Per-node max extended sequence — used to seed the SequenceTracker on startup. */
  lastSequences(): Array<{ node_id: number; extended: number }> {
    const rows = this.lastSeqStmt.all() as Array<{ node_id: number; ext: number }>;
    return rows.map((r) => ({ node_id: r.node_id, extended: r.ext }));
  }

  getCursor(key: string): number {
    const row = this.getCursorStmt.get(key) as { value: number } | undefined;
    return row ? row.value : 0;
  }
  setCursor(key: string, value: number, ts: number = Date.now()): void {
    this.setCursorStmt.run({ key, value, ts });
  }

  upsertRaceConfig(cfg: RaceConfig): void {
    this.upsertRaceStmt.run(cfg);
  }
  getRaceConfig(raceId: number): RaceConfig | undefined {
    return this.getRaceStmt.get(raceId) as RaceConfig | undefined;
  }
  getActiveRaceConfig(): RaceConfig | undefined {
    return this.activeRaceStmt.get() as RaceConfig | undefined;
  }

  nodeStats(): NodeStat[] {
    return this.nodeStatsStmt.all() as NodeStat[];
  }

  recentFixes(sinceTs: number, limit: number, raceId?: number | null): QueuedFix[] {
    if (raceId !== undefined && raceId !== null) {
      return this.recentFixesByRaceStmt.all(raceId, sinceTs, limit) as QueuedFix[];
    }
    return this.recentFixesStmt.all(sinceTs, limit) as QueuedFix[];
  }
}

export interface NodeStat {
  node_id: number;
  boat_id: number | null;
  last_seen_ms: number | null;
  last_rssi: number | null;
  last_snr: number | null;
  packets: number;
}
