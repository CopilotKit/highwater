import { datedRows } from "./facts.ts";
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

export interface SpanLoop<T> {
  /** The connector type: the span log is `<source>_cost_read`, the read's log `<source>_read` unless `event` says. */
  source: string;
  /** The read's log event. Default `<source>_read`. */
  event?: string;
  /** The raw kind the rows are stored under: a read of every span covers it completely. */
  kind: string;
  spans: { from: string; to: string }[];
  read(span: { from: string; to: string }): Promise<SpanRead<T>>;
  /** A row's vendor day; rows without a readable one are not stored. */
  dayOf(row: T): string | null | undefined;
  /** The rows as raw records (bucketRecords by day and dimensions, or one entity per row). */
  records(rows: T[]): RawRecord[];
  /** Records read before the spans (key names): stored with the rows. */
  meta?: RawRecord[];
  /** The time the whole read started (it includes the metadata read). Default: now. */
  started?: number;
}

export async function readSpans<T>(ctx: CollectContext<unknown>, o: SpanLoop<T>): Promise<FetchOutput> {
  const started = o.started ?? Date.now();
  const rows: T[] = [];
  let unreadable = 0;
  for (const span of o.spans) {
    const t0 = Date.now();
    const r = await o.read(span);
    const d = datedRows(r.rows, o.dayOf);
    unreadable += d.unreadable;
    for (const x of d.dated) rows.push(x);
    ctx.log({ event: `${o.source}_cost_read`, from: span.from, to: span.to, rows: r.rows.length, unreadable: d.unreadable, ...r.log, ms: Date.now() - t0 });
  }
  const records = [...(o.meta ?? []), ...o.records(rows)];
  ctx.log({ event: o.event ?? `${o.source}_read`, from: ctx.window.from, to: ctx.window.to, spans: o.spans.length, rows: rows.length, records: records.length, unreadable, ms: Date.now() - started });
  return { records, complete: [o.kind], unreadable };
}
