// Exponential backoff with full jitter, capped. Drives WHEN the forwarder retries; the
// forwarder core (runOnce) is timing-agnostic so it stays fully testable.

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  jitter: boolean;
  random?: () => number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 2000, maxMs: 300000, jitter: true };

export function backoffMs(attempt: number, opts: BackoffOptions = DEFAULT_BACKOFF): number {
  const capExp = Math.min(opts.maxMs, opts.baseMs * 2 ** Math.min(Math.max(attempt, 0), 20));
  if (!opts.jitter) return Math.round(capExp);
  const rnd = opts.random ?? Math.random;
  return Math.round(capExp * (0.5 + rnd() * 0.5)); // full-ish jitter in [0.5x, 1.0x]
}
