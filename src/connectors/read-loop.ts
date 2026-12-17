import { datedRows, isDay } from "./facts.ts";
import type { CollectContext, FetchOutput, RawRecord, ReadGap } from "./types.ts";

/**
 * The read loop every connector reads its vendor through: read each span of the window (a vendor caps each request at
 * N days, or serves old days by the month), keep the rows with a readable day (the rest are counted, so the read is not
 * complete), log each span, then store the rows, the metadata read before them (key names) and any other dated kind
 * read beside them (invoices, a usage series) as raw records. `derive` turns those into facts.
 */
export interface SpanRead<T> {
  rows: T[];
  /** Extra fields for the span's log line (the vendor's query time, refresh stamp, ...). */
  log?: Record<string, unknown>;
  /** Parts of the span that failed while the rest was read (FetchOutput.gaps). */
  gaps?: ReadGap[];
}

export interface Span {
  from: string;
  to: string;
}

/**
 * Another dated kind a read holds beside its spans' rows, read whole (a vendor's invoice list, a month's usage series):
 * its records, how many rows the vendor sent, and how many had no readable day (counted, never stored). See sideKind.
 */
export interface SideKind {
  kind: string;
  records: RawRecord[];
  rows: number;
  unreadable: number;
}

/** Vendor rows of a side kind: the dated ones as records (`records`), the rest counted. */
export function sideKind<S>(kind: string, rows: S[], dayOf: (row: S) => string | null | undefined, records: (dated: S[]) => RawRecord[]): SideKind {
  const d = datedRows(rows, dayOf);
  return { kind, records: records(d.dated), rows: rows.length, unreadable: d.unreadable };
}

export interface SpanLoop<T, S extends Span = Span> {
  /** The connector type: the span log is `<source>_cost_read`, the read's log `<source>_read`, unless the events say. */
  source: string;
  /** The read's log event. Default `<source>_read`. */
  event?: string;
  /** The span's log event. Default `<source>_cost_read`. */
  spanEvent?: string;
  /** The raw kind the rows are stored under: a read of every span covers it completely. */
  kind: string;
  /** Other kinds `records` writes from the same rows (complete too). */
  kinds?: string[];
  /** The spans, in read order. A span may carry what its read needs (an endpoint, a granularity). */
  spans: S[];
  read(span: S): Promise<SpanRead<T>>;
  /** A row's vendor day; rows without a readable one are not stored. */
  dayOf(row: T): string | null | undefined;
  /**
   * Drop the rows a span's read returned for days outside it (vendors that answer with the day before or after a
   * span). Rows with no readable day are kept, so they are counted.
   */
  clip?: boolean;
  /** The rows as raw records (bucketRecords by day and dimensions, or one entity per row). */
  records(rows: T[]): RawRecord[];
  /** Records read before the spans (key names): stored with the rows. */
  meta?: RawRecord[];
  /** Other dated kinds read whole beside the spans (sideKind): stored after the rows, complete, unreadable counted. */
  side?: SideKind[];
  /** The days the read covered, when more than the window (a vendor that serves whole months). Default: the window. */
  covered?: Span;
  /** Extra fields for the read's log line, from the dated rows (counts per kind of row, ...). */
  log?(rows: T[]): Record<string, unknown>;
  /** The time the whole read started (it includes the metadata read). Default: now. */
  started?: number;
}

/** The rows whose day is inside `span`, and every row with no readable day (so a caller can still count it). */
export function clipToSpan<T>(rows: T[], span: Span, dayOf: (row: T) => string | null | undefined): T[] {
  return rows.filter((r) => {
    const d = dayOf(r);
    return !isDay(d) || (d >= span.from && d <= span.to);
  });
}

export async function readSpans<T, S extends Span = Span>(ctx: CollectContext<unknown>, o: SpanLoop<T, S>): Promise<FetchOutput> {
  const started = o.started ?? Date.now();
  const rows: T[] = [];
  let unreadable = 0;
  const gaps: ReadGap[] = [];
  for (const span of o.spans) {
    const t0 = Date.now();
    const r = await o.read(span);
    const got = o.clip ? clipToSpan(r.rows, span, o.dayOf) : r.rows;
    const d = datedRows(got, o.dayOf);
    unreadable += d.unreadable;
    for (const x of d.dated) rows.push(x);
    for (const g of r.gaps ?? []) gaps.push(g);
    ctx.log({ event: o.spanEvent ?? `${o.source}_cost_read`, from: span.from, to: span.to, rows: got.length, unreadable: d.unreadable, ...(r.gaps?.length ? { gaps: r.gaps.length } : {}), ...r.log, ms: Date.now() - t0 });
  }
  const side = o.side ?? [];
  for (const s of side) unreadable += s.unreadable;
  const records = [...(o.meta ?? []), ...o.records(rows), ...side.flatMap((s) => s.records)];
  const sideLog = side.length ? { side: Object.fromEntries(side.map((s) => [s.kind, { rows: s.rows, unreadable: s.unreadable }])) } : {};
  ctx.log({ event: o.event ?? `${o.source}_read`, from: ctx.window.from, to: ctx.window.to, spans: o.spans.length, rows: rows.length, ...o.log?.(rows), ...sideLog, records: records.length, unreadable, ...(gaps.length ? { gaps: gaps.length } : {}), ms: Date.now() - started });
  return { records, complete: [o.kind, ...(o.kinds ?? []), ...side.map((s) => s.kind)], ...(o.covered ? { covered: o.covered } : {}), unreadable, ...(gaps.length ? { gaps } : {}) };
}
