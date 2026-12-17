/**
 * The one way a provider's total (an invoice, a period's cost, a billed meter, a card charge) is booked over the days and
 * line items it covers: split by usage share, or evenly over the period's time when there is no usage to split it by.
 * The parts are whole cents and add up to the total exactly (largest remainder); a total is never lumped on one day of
 * its period and never dropped.
 */

const DAY_MS = 86_400_000;

/**
 * `total` split over `parts` by weight, in whole cents that add up to the total exactly. Parts with no usable weight
 * (none, or all zero) share it equally. No parts: nothing to book it on (the caller books it as one line).
 */
export function split<K>(total: number, parts: { key: K; weight: number }[]): { key: K; amount: number }[] {
  if (!parts.length) return [];
  const cents = Math.round(total * 100);
  const w = parts.map((p) => (Number.isFinite(p.weight) && p.weight > 0 ? p.weight : 0));
  const sum = w.reduce((t, x) => t + x, 0);
  const weights = sum > 0 ? w : parts.map(() => 1);
  const all = sum > 0 ? sum : parts.length;
  const exact = weights.map((x) => (cents * x) / all);
  const floor = exact.map((x) => Math.floor(x));
  let left = cents - floor.reduce((t, x) => t + x, 0);
  // The cents left go to the parts with the largest remainders (ties: the earlier part).
  const order = exact.map((x, i) => ({ i, r: x - floor[i] })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floor[i]++;
    left--;
  }
  return parts.map((p, i) => ({ key: p.key, amount: floor[i] / 100 }));
}

/**
 * [start, end) instants -> each UTC day it touches and that day's share of it, by time. An empty or reversed span is
 * its start day, whole.
 */
export function dayShares(start: string, end: string): { day: string; share: number }[] {
  const a = Date.parse(start);
  const b = Date.parse(end);
  if (!(b > a)) return [{ day: start.slice(0, 10), share: 1 }];
  const out: { day: string; share: number }[] = [];
  for (let t = Math.floor(a / DAY_MS) * DAY_MS; t < b; t += DAY_MS) {
    const part = Math.min(b, t + DAY_MS) - Math.max(a, t);
    if (part > 0) out.push({ day: new Date(t).toISOString().slice(0, 10), share: part / (b - a) });
  }
  return out;
}

/** `total` over the UTC days of [start, end), by each day's share of the time, in cents that add up to it. */
export function overDays(total: number, start: string, end: string): { day: string; amount: number; share: number }[] {
  const days = dayShares(start, end);
  const parts = split(total, days.map((d) => ({ key: d, weight: d.share })));
  return parts.map((p) => ({ day: p.key.day, share: p.key.share, amount: p.amount }));
}
