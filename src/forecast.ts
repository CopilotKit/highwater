import { DAY_MS, HOUR_MS } from "./time.ts";


/**
 * Burn rate per day = max(last 24 h spend, last 7 d spend / 7).
 * Taking the max catches a sudden spike. null when both are unknown.
 */
export function burnPerDay(spend24h: number | null, spend7d: number | null): number | null {
  const parts: number[] = [];
  if (spend24h != null && Number.isFinite(spend24h)) parts.push(Math.max(0, spend24h));
  if (spend7d != null && Number.isFinite(spend7d)) parts.push(Math.max(0, spend7d) / 7);
  if (parts.length === 0) return null;
  return Math.max(...parts);
}

/**
 * Hours until `remaining` is used up at `burnPerDay`.
 * 0 when nothing is left. null when unknown or when there is no burn.
 */
export function hoursLeft(remaining: number | null, burn: number | null): number | null {
  if (remaining == null) return null;
  if (remaining <= 0) return 0;
  if (burn == null || burn <= 0) return null;
  return (remaining / burn) * 24;
}

export interface DayBucket {
  /** Bucket start, UTC. Buckets are one day long. */
  start: Date;
  value: number;
}

/**
 * Spend inside [windowStart, now] from daily buckets. The current (partial) bucket covers
 * [start, now] only. Spend inside a bucket is treated as even over time.
 */
export function windowSum(buckets: DayBucket[], windowStart: Date, now: Date): number {
  let total = 0;
  for (const b of buckets) {
    const bStart = b.start.getTime();
    const bEnd = Math.min(bStart + DAY_MS, now.getTime());
    const span = bEnd - bStart;
    if (span <= 0) continue;
    const from = Math.max(bStart, windowStart.getTime());
    const to = bEnd;
    if (to <= from) continue;
    total += b.value * ((to - from) / span);
  }
  return total;
}

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** Monday 00:00 UTC of the week that contains d. */
export function startOfUtcWeek(d: Date): Date {
  const day = startOfUtcDay(d);
  const dow = (day.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(day.getTime() - dow * DAY_MS);
}

export type ResetPeriod = "daily" | "weekly" | "monthly";

/** Next reset time for a limit that resets daily, weekly (Monday) or monthly, all UTC. */
export function nextReset(period: ResetPeriod, now: Date): Date {
  switch (period) {
    case "daily":
      return new Date(startOfUtcDay(now).getTime() + DAY_MS);
    case "weekly":
      return new Date(startOfUtcWeek(now).getTime() + 7 * DAY_MS);
    case "monthly":
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  }
}

export function hoursUntil(when: Date, now: Date): number {
  return (when.getTime() - now.getTime()) / HOUR_MS;
}

/** ISO string of the start of the UTC hour. Used as the snapshot sort key. */
export function hourIso(d: Date): string {
  const h = new Date(Math.floor(d.getTime() / HOUR_MS) * HOUR_MS);
  return h.toISOString();
}

