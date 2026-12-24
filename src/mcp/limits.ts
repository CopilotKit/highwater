/**
 * A rate limit per key (per grant): each key has its own token bucket of `perMinute`, refilled at `perMinute` a minute,
 * the same math as rateLimiter in receive.ts (the global /mcp limit uses that one as it is). A key idle for
 * `idleSweepMs` is forgotten (its bucket would be full again by then anyway), so the map stays bounded by active keys.
 */
export interface KeyedLimiter {
  (key: string): { ok: boolean; retryAfterS: number };
  /** How many keys are held now. */
  size(): number;
  /** Whether the key has a token now, without taking it (and when it will, if not). */
  peek(key: string): { ok: boolean; retryAfterS: number };
  /** Give back one token taken from the key (never above a full bucket). */
  refund(key: string): void;
}

export function keyedLimiter(perMinute: number, clock: () => number = Date.now, idleSweepMs = 10 * 60_000): KeyedLimiter {
  const perMs = perMinute / 60_000;
  const buckets = new Map<string, { tokens: number; at: number }>();
  let swept = clock();
  const sweep = (now: number) => {
    if (now - swept < idleSweepMs) return;
    swept = now;
    for (const [k, b] of buckets) if (now - b.at >= idleSweepMs) buckets.delete(k);
  };
  const wait = (tokens: number) => Math.max(1, Math.ceil((1 - tokens) / perMs / 1000));
  const limit = (key: string) => {
    const now = clock();
    sweep(now);
    const b = buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * perMs);
    b.at = now;
    buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true, retryAfterS: 0 };
    }
    return { ok: false, retryAfterS: wait(b.tokens) };
  };
  const peek = (key: string) => {
    const b = buckets.get(key);
    if (!b) return { ok: true, retryAfterS: 0 };
    const tokens = Math.min(perMinute, b.tokens + (clock() - b.at) * perMs);
    return tokens >= 1 ? { ok: true, retryAfterS: 0 } : { ok: false, retryAfterS: wait(tokens) };
  };
  const refund = (key: string) => {
    const b = buckets.get(key);
    if (b) b.tokens = Math.min(perMinute, b.tokens + 1);
  };
  return Object.assign(limit, { size: () => buckets.size, peek, refund });
}
