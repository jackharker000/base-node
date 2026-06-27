// Ingest path: decoded serial UPLINK frame -> extended sequence -> authoritative store.
import type { DecodedUplinkFrame } from '../contract/serial';
import { SequenceTracker } from './sequence';
import type { InsertResult, Store } from './store';

export interface IngestOptions {
  defaultRaceId: number | null;
  /** Clock for the fallback reception timestamp when the ESP32 supplies none. */
  now?: () => number;
}

export class Ingestor {
  private readonly now: () => number;

  constructor(
    private readonly store: Store,
    private readonly seq: SequenceTracker,
    private readonly opts: IngestOptions,
  ) {
    this.now = opts.now ?? Date.now;
    // Seed extended sequences from the DB so they stay monotonic across restarts.
    for (const { node_id, extended } of store.lastSequences()) this.seq.seed(node_id, extended);
  }

  ingestUplink(f: DecodedUplinkFrame): InsertResult {
    const extended = this.seq.extend(f.node_id, f.sequence);
    // Base reception time is authoritative for ordering; fall back to wall clock if the
    // ESP32 had no disciplined clock yet (rx_time_ms == 0).
    const ts = f.rx_time_ms > 0 ? f.rx_time_ms : this.now();
    return this.store.insertFix({
      node_id: f.node_id,
      boat_id: null,
      race_id: this.opts.defaultRaceId,
      ts,
      lat: f.latitude_e7,
      lon: f.longitude_e7,
      sog: f.speed_cms,
      cog: f.course_cdeg,
      battery_mv: f.battery_mv,
      seq: extended,
      rssi: f.rssi_dbm,
      snr: f.snr_cdb,
      flags: f.flags,
      gps_time: f.gps_time,
    });
  }
}
