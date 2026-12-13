import { datedRows, isDay } from "./facts.ts";
import type { CollectContext, FetchOutput, RawRecord } from "./types.ts";

/**
 * The read loop of a connector that reads a window span by span (a vendor caps each request at N days): read each
 * span, keep the rows with a readable day (the rest are counted, so the read is not complete), log each span, then
 * store the rows and the metadata read before them (key names) as raw records. `derive` turns those into facts.
 */
export interface SpanRead<T> {
  rows: T[];
  /** Extra fields for the span's log line (the vendor's query time, refresh stamp, ...). */
  log?: Record<string, unknown>;
}

export interface Span {
  from: string;
  to: string;
}

export interface SpanLoop<T> {
  /** The connector type: the span log is `<source>_cost_read`, the read's log `<source>_read` unless `event` says. */
  source: string;
  /** The read's log event. Default `<source>_read`. */
  event?: string;
  /** The raw kind the rows are stored under: a read of every span covers it completely. */
  kind: string;
  spans: Span[];
  read(span: Span): Promise<SpanRead<T>>;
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

export async function readSpans<T>(ctx: CollectContext<unknown>, o: SpanLoop<T>): Promise<FetchOutput> {
  const started = o.started ?? Date.now();
  const rows: T[] = [];
  let unreadable = 0;
  for (const span of o.spans) {
    const t0 = Date.now();
    const r = await o.read(span);
    const got = o.clip ? clipToSpan(r.rows, span, o.dayOf) : r.rows;
    const d = datedRows(got, o.dayOf);
    unreadable += d.unreadable;
    for (const x of d.dated) rows.push(x);
    ctx.log({ event: `${o.source}_cost_read`, from: span.from, to: span.to, rows: got.length, unreadable: d.unreadable, ...r.log, ms: Date.now() - t0 });
  }
  const records = [...(o.meta ?? []), ...o.records(rows)];
  ctx.log({ event: o.event ?? `${o.source}_read`, from: ctx.window.from, to: ctx.window.to, spans: o.spans.length, rows: rows.length, ...o.log?.(rows), records: records.length, unreadable, ms: Date.now() - started });
  return { records, complete: [o.kind], unreadable };
}
