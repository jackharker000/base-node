import { describe, it, expect } from 'vitest';
import { SequenceTracker, SEQ_MOD } from '../src/ingest/sequence';

describe('SequenceTracker', () => {
  it('returns the wire seq for the first packet from a node', () => {
    const t = new SequenceTracker();
    expect(t.extend(42, 1000)).toBe(1000);
  });

  it('advances by the forward delta for newer packets', () => {
    const t = new SequenceTracker();
    expect(t.extend(42, 1000)).toBe(1000);
    expect(t.extend(42, 1001)).toBe(1001);
    expect(t.extend(42, 1005)).toBe(1005);
  });

  it('maps an exact retransmit to the same extended seq (idempotent)', () => {
    const t = new SequenceTracker();
    t.extend(42, 1000);
    t.extend(42, 1005);
    // a retransmit of 1000 after we advanced to 1005
    expect(t.extend(42, 1000)).toBe(1000);
    // and the live pointer is unchanged: next newer still advances correctly
    expect(t.extend(42, 1006)).toBe(1006);
  });

  it('keeps climbing across a wire wrap (wrap-safe, no collision)', () => {
    const t = new SequenceTracker();
    t.seed(42, 65535); // last extended was 65535 (wire 65535)
    expect(t.extend(42, 0)).toBe(SEQ_MOD); // 65536, not 0
    expect(t.extend(42, 1)).toBe(SEQ_MOD + 1);
    expect(t.extend(42, 2)).toBe(SEQ_MOD + 2);
  });

  it('handles a wrap that happens mid-stream', () => {
    const t = new SequenceTracker();
    t.extend(42, 65534);
    expect(t.extend(42, 65535)).toBe(65535);
    expect(t.extend(42, 0)).toBe(65536);
    expect(t.extend(42, 1)).toBe(65537);
    // retransmit of 65535 across the wrap still maps to 65535
    expect(t.extend(42, 65535)).toBe(65535);
  });

  it('tracks nodes independently', () => {
    const t = new SequenceTracker();
    expect(t.extend(1, 10)).toBe(10);
    expect(t.extend(2, 5000)).toBe(5000);
    expect(t.extend(1, 11)).toBe(11);
    expect(t.extend(2, 5001)).toBe(5001);
  });

  it('seeds from a persisted extended seq so it stays monotonic across restart', () => {
    const t = new SequenceTracker();
    t.seed(42, 3 * SEQ_MOD + 100); // many wraps already persisted
    expect(t.extend(42, 101)).toBe(3 * SEQ_MOD + 101);
    expect(t.lastExtended(42)).toBe(3 * SEQ_MOD + 101);
  });
});
