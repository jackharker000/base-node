// Sequence de-wrapping: turn the 16-bit on-air `sequence` into an EXTENDED monotonic
// sequence so the UNIQUE(node_id, seq) key is BOTH idempotent and wrap-safe.
//
//  - A retransmit of the same packet maps to the SAME extended seq (-> ON CONFLICT DO
//    NOTHING dedupes it).
//  - When the wire seq wraps 65535 -> 0, the extended seq keeps climbing (65535 -> 65536),
//    so it never collides with the previous epoch's seq 0.
//
// Uses RFC-1982-style serial-number arithmetic: a small forward step is "newer", a step
// of more than half the space is interpreted as a retransmit/out-of-order within the
// window. (Missing > 32768 packets between two receptions from one node is not a regime
// this fleet operates in.)

export const SEQ_MOD = 0x10000; // 65536
export const SEQ_WRAP_THRESHOLD = SEQ_MOD / 2; // 32768

interface NodeSeqState {
  wire: number; // last wire seq used to advance `extended`
  extended: number; // extended seq corresponding to `wire`
}

export class SequenceTracker {
  private readonly last = new Map<number, NodeSeqState>();

  /**
   * Seed per-node state from persisted extended sequences (e.g. on startup, from the DB's
   * MAX(seq) per node) so extended sequences stay monotonic across restarts.
   */
  seed(nodeId: number, lastExtended: number): void {
    this.last.set(nodeId, { wire: ((lastExtended % SEQ_MOD) + SEQ_MOD) % SEQ_MOD, extended: lastExtended });
  }

  /** Deterministically map (nodeId, wireSeq) to its extended sequence. */
  extend(nodeId: number, wireSeq: number): number {
    const wire = wireSeq & 0xffff;
    const prev = this.last.get(nodeId);
    if (prev === undefined) {
      this.last.set(nodeId, { wire, extended: wire });
      return wire;
    }

    const forwardDelta = (wire - prev.wire + SEQ_MOD) % SEQ_MOD;
    if (forwardDelta === 0) {
      return prev.extended; // exact duplicate of the most recent
    }
    if (forwardDelta < SEQ_WRAP_THRESHOLD) {
      // newer (possibly across a wire wrap): advance.
      const extended = prev.extended + forwardDelta;
      this.last.set(nodeId, { wire, extended });
      return extended;
    }
    // Backward within the window: a retransmit / reorder. Same epoch; do NOT advance.
    const backwardDelta = SEQ_MOD - forwardDelta;
    return prev.extended - backwardDelta;
  }

  /** Last extended sequence advanced to for a node, or undefined if unseen. */
  lastExtended(nodeId: number): number | undefined {
    return this.last.get(nodeId)?.extended;
  }
}
