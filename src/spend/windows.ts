import type { ConnectorDescription, HistoryLimit } from "../connectors/types.ts";
import { mergeRanges, type DayRange } from "../raw-store.ts";
import { addDays, addMonths, monthStart } from "../time.ts";

/**
 * Which days a collect reads from a vendor. Pure: the raw store's coverage in, day ranges out.
 *   initial      nothing stored yet: from collect.backfill_from (a date, or max: the connector's history limit, the
 *                default) or backfill_days ago, to today;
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
  /** Set when the plan starts before closedBefore: the day it started on. A refetch keeps those days; any other plan drops them. */
  beforeClosed?: string;
}

export type Lookback = NonNullable<ConnectorDescription["lookback"]>;

/** A connector's settlement lookback: its own, else its reread days. */
export const lookbackOf = (d: ConnectorDescription): Lookback => d.lookback ?? { days: d.rereadDays };

/**
 * The first day an incremental read starts on: `days` before the high-water mark; for a vendor that restates the month,
 * no later than the 1st of today's month, or of the previous month until its close (day `monthClose` of this one).
 */
export function lookbackFrom(lb: Lookback, hwm: string, today: string): string {
  if (lb.fromNext) return hwm < today ? addDays(hwm, 1) : today;
  let from = addDays(hwm < today ? hwm : today, -lb.days);
  if (lb.monthClose != null) {
    const restated = Number(today.slice(8, 10)) <= lb.monthClose ? monthStart(addDays(monthStart(today), -1)) : monthStart(today);
    if (restated < from) from = restated;
  }
  return from;
}

/**
 * The first day a source's reads may ask for or replace: its closed_before from that (UTC) day on. null before that day,
 * and for a source without one: reads work as if it were not set.
 */
export const closedFloor = (closedBefore: string | null, today: string): string | null => (closedBefore && today >= closedBefore ? closedBefore : null);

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
  /** Where the first read starts (initialFrom: a date, or max for the connector's history limit). */
  initialFrom: string;
  /** --backfill-from: fill the days from here that no read covered. */
  backfillFrom?: string;
  /** --refetch-from: read again from here, covered or not. */
  refetchFrom?: string;
  /** The connector's history limit (ConnectorDescription.history): a vendor limit clips every read. */
  history?: HistoryLimit;
  /** closedFloor: every plan but a refetch starts here at the earliest. */
  closedBefore?: string | null;
}

/** Ranges (or anything with a day range: gaps) with nothing before `floor`: one wholly before it is dropped. */
export function clipToHistory<R extends DayRange>(ranges: R[], floor: string | null): R[] {
  if (!floor) return ranges;
  return ranges.filter((r) => r.to >= floor).map((r) => ({ ...r, from: r.from < floor ? floor : r.from }));
}

export function planFetch(p: PlanInput): FetchPlan {
  const plan = planRanges(p);
  const floor = p.history?.by === "vendor" ? addDays(p.today, -p.history.days) : null;
  const from = plan.ranges[0]?.from;
  const clipped = floor && from && from < floor ? { from, historyFrom: floor } : null;
  const ranges = clipToHistory(plan.ranges, floor);
  const beforeClosed = p.closedBefore && ranges[0]?.from < p.closedBefore ? ranges[0].from : null;
  return { ...plan, ranges: plan.mode === "refetch" ? ranges : clipToHistory(ranges, p.closedBefore ?? null), ...(clipped ? { clipped } : {}), ...(beforeClosed ? { beforeClosed } : {}) };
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

/**
 * The first day of a first read: collect.backfill_from when it is a date; with `max` (the default when neither
 * backfill_from nor backfill_days is set) the connector's history limit; else backfill_days ago.
 */
export function initialFrom(collect: { backfill_from: string | null; backfill_days: number | null }, history: HistoryLimit, today: string): string {
  if (collect.backfill_from && collect.backfill_from !== "max") return collect.backfill_from;
  if (collect.backfill_from !== "max" && collect.backfill_days != null) return addDays(today, -collect.backfill_days);
  return addDays(today, -history.days);
}

/** Calendar months per chunk of a long read (chunkRanges). */
export const CHUNK_MONTHS = 3;

/**
 * Ranges cut into chunks of at most CHUNK_MONTHS calendar months, oldest first, so a long first read is stored chunk by
 * chunk: an interrupted read keeps what it stored, and the next run reads on from its high-water mark. A range that
 * fits in one chunk is left whole.
 */
export function chunkRanges(ranges: DayRange[], months = CHUNK_MONTHS): DayRange[] {
  const out: DayRange[] = [];
  for (const r of ranges) {
    for (let from = r.from; from <= r.to; ) {
      const end = addDays(addMonths(from, months), -1);
      const to = end < r.to ? end : r.to;
      out.push({ from, to });
      from = addDays(to, 1);
    }
  }
  return out;
}
