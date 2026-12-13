import type { ConnectorDescription } from "../connectors/types.ts";
import { mergeRanges, type DayRange } from "../raw-store.ts";
import { addDays, monthStart } from "../time.ts";

/**
 * Which days a collect reads from a vendor. Pure: the raw store's coverage in, day ranges out.
 *   initial      nothing stored yet: from collect.backfill_from (or backfill_days ago) to today;
 *   incremental  from the high-water mark (newest day read) less the connector's settlement lookback, to today;
 *   backfill     (--backfill-from) also the days from that day that no read has covered: missing ranges only;
 *   refetch      (--refetch-from, one named source) everything from that day again: closed history, on request.
 */
export type FetchMode = "initial" | "incremental" | "backfill" | "refetch";

export interface FetchPlan {
  mode: FetchMode;
  ranges: DayRange[];
  /** The newest day any read covered; null before the first read. */
  hwm: string | null;
  /** Set when the vendor's history cut days off the plan: the first day asked for, and the first day it serves. */
  clipped?: { from: string; historyFrom: string };
}

export type Lookback = NonNullable<ConnectorDescription["lookback"]>;

/** A connector's settlement lookback: its own, else its reread days. */
export const lookbackOf = (d: ConnectorDescription): Lookback => d.lookback ?? { days: d.rereadDays };

/**
 * The first day an incremental read starts on: `days` before the high-water mark; for a vendor that restates the month,
 * no later than the 1st of today's month, or of the previous month until its close (day `monthClose` of this one).
 */
export function lookbackFrom(lb: Lookback, hwm: string, today: string): string {
  let from = addDays(hwm < today ? hwm : today, -lb.days);
  if (lb.monthClose != null) {
    const restated = Number(today.slice(8, 10)) <= lb.monthClose ? monthStart(addDays(monthStart(today), -1)) : monthStart(today);
    if (restated < from) from = restated;
  }
  return from;
}

/** The days in [from, to] that no covered range holds. */
export function missingRanges(coverage: DayRange[], from: string, to: string): DayRange[] {
  const out: DayRange[] = [];
  let cursor = from;
  for (const c of mergeRanges(coverage)) {
    if (c.to < cursor) continue;
    if (c.from > to) break;
    if (c.from > cursor) out.push({ from: cursor, to: addDays(c.from, -1) < to ? addDays(c.from, -1) : to });
    cursor = addDays(c.to, 1);
    if (cursor > to) return out;
  }
  if (cursor <= to) out.push({ from: cursor, to });
  return out;
}

export interface PlanInput {
  lookback: Lookback;
  coverage: DayRange[];
  today: string;
  /** Where the first read starts (collect.backfill_from, or backfill_days ago). */
  initialFrom: string;
  /** --backfill-from: fill the days from here that no read covered. */
  backfillFrom?: string;
  /** --refetch-from: read again from here, covered or not. */
  refetchFrom?: string;
  /** The vendor serves this many days back at most (ConnectorDescription.historyDays). */
  historyDays?: number;
}

/** Ranges cut to the vendor's history: nothing before `floor` (a range wholly before it is dropped). */
export function clipToHistory(ranges: DayRange[], floor: string | null): DayRange[] {
  if (!floor) return ranges;
  return ranges.filter((r) => r.to >= floor).map((r) => ({ from: r.from < floor ? floor : r.from, to: r.to }));
}

export function planFetch(p: PlanInput): FetchPlan {
  const plan = planRanges(p);
  const floor = p.historyDays != null ? addDays(p.today, -p.historyDays) : null;
  const from = plan.ranges[0]?.from;
  const clipped = floor && from && from < floor ? { from, historyFrom: floor } : null;
  return { ...plan, ranges: clipToHistory(plan.ranges, floor), ...(clipped ? { clipped } : {}) };
}

function planRanges(p: PlanInput): FetchPlan {
  const covered = mergeRanges(p.coverage);
  const hwm = covered.length ? covered.reduce((m, c) => (c.to > m ? c.to : m), covered[0].to) : null;
  if (p.refetchFrom) return { mode: "refetch", ranges: [{ from: p.refetchFrom, to: p.today }], hwm };
  if (!hwm) return { mode: "initial", ranges: [{ from: p.backfillFrom ?? p.initialFrom, to: p.today }], hwm };
  const recent = { from: lookbackFrom(p.lookback, hwm, p.today), to: p.today };
  const missing = p.backfillFrom ? missingRanges(covered, p.backfillFrom, p.today) : [];
  return { mode: missing.some((m) => m.to < recent.from) ? "backfill" : "incremental", ranges: mergeRanges([...missing, recent]), hwm };
}
