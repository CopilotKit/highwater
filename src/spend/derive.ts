import type { ConnectorConfig, SpendConfig } from "../config/index.ts";
import { rawPair } from "../connectors/raw.ts";
import { readClock } from "../connectors/read-loop.ts";
import type { CollectOutput, FactInput, ReadGap } from "../connectors/types.ts";
import { loadCardCharges, loadChargeReviews, syncRegistry, upsertAccountPayments, upsertCardCharges, upsertCards, upsertFacts, upsertHeldCharges, upsertPaymentEvents, replaceReported, type Db, type UpsertResult } from "../db.ts";
import { loadCoverage, loadRaw, pushedRange, type DayRange } from "../raw-store.ts";
import { addDays, isoDay, monthStart } from "../time.ts";
import type { LogFn } from "../types.ts";
import { excludedSource, splitExcluded } from "./exclusions.ts";
import { spendSourceCounts } from "./series.ts";

/**
 * Raw store -> facts: one connector's stored records for some days go through its derive (every rule: merchant and
 * exclusion rules, card owners, prices, the product map) and the core's exclusions, and replace what is stored for
 * those days. No vendor is called here; collect runs it after each read, rederive on its own.
 */

export interface DeriveDeps {
  config: SpendConfig;
  db: Db;
  now: Date;
  log: LogFn;
}

export interface Derived {
  /** Facts the connector derived (before the core's exclusions). */
  facts: number;
  facts_written: UpsertResult;
  excluded: number;
  held: number;
  held_removed: number;
  paymentEvents: number;
  cards: number;
  unparsed: number;
  unreadable: number;
  /** Day ranges the derive could not book yet (CollectOutput.keep): their stored facts stayed. */
  kept: number;
  records: number;
  /** Days the derive had no dollars for (CollectOutput.gaps). */
  gaps: ReadGap[];
}

/** Dated output outside the window is dropped: a derive may see records from before it (a month's series from its 1st). */
function clip(out: CollectOutput, w: DayRange): CollectOutput {
  const inside = (d: string) => d >= w.from && d <= w.to;
  return { ...out, facts: out.facts.filter((f) => inside(f.date)), held: out.held.filter((h) => inside(h.date)), cardCharges: out.cardCharges?.filter((c) => inside(c.date)) };
}

/** A connector's derive for some days, computed but not stored yet (derivePlan), then stored whole or a slice at a time. */
export interface DerivePlan {
  /** The days the derive books: the asked days, from further back when the connector rebooks its last days. */
  window: DayRange;
  res: CollectOutput;
  records: number;
  unreadable: number;
  keep?: DayRange[];
  /** Facts counted toward spend, and the excluded line items (kept apart). */
  counted: FactInput[];
  excluded: FactInput[];
}

/**
 * One connector's facts, held charges, payment events and cards for `asked` from the raw store, not stored yet.
 * `fetchUnreadable`: rows the read just before could not store; with any, nothing stored is zeroed. `loadTo`: load
 * records through this day too (a rebuild resumed below where it stopped sees the records of the days above). `floor`:
 * book no day before this one (a rebuild in progress has not rebuilt them yet: their stored facts are the earlier
 * version's, and new-derive facts beside them would count a period twice).
 */
export async function derivePlan(d: DeriveDeps, k: ConnectorConfig, asked: DayRange, fetchUnreadable = 0, loadTo?: string, floor?: string): Promise<DerivePlan> {
  const pair = derivable(k);
  if (!pair) throw new Error(`connector ${k.id} does not collect`);
  const today = isoDay(d.now);
  // A vendor that books a closed bill back (rederiveDays): the derive covers at least those last days, and loads records
  // that many days before its window and through today, so a billing period it splits is whole on both sides (Railway:
  // the invoice of the month just ended; the open period, whose days after the window are stored but not yet marked read).
  const back = k.connector.describe.rederiveDays ?? 0;
  const wide = back && addDays(today, -back) < asked.from ? { from: addDays(today, -back), to: asked.to } : asked;
  const window = floor && wide.from < floor ? { from: floor, to: wide.to } : wide;
  // From the 1st of the window's month: a derive can need the month so far (Depot's allowances are used up from the 1st).
  const to = back ? today : loadTo && loadTo > window.to ? loadTo : window.to;
  const records = await loadRaw(d.db, k.id, { from: monthStart(addDays(wide.from, -back)), to });
  // A spend source also applies the reviews given in the dashboard (charge_review), after its config's reviewed_charges.
  const chargeReviews = k.connector.reviewedCharges ? await loadChargeReviews(d.db) : undefined;
  const serviceCharges = k.connector.serviceChargesOf ? (await loadCardCharges(d.db, [k.connector.serviceChargesOf(k.options)])).map((c) => ({ day: c.day, amount: Number(c.amount) })) : undefined;
  const res = clip(pair.derive(records, { id: k.id, options: k.options, timeZone: d.config.org.time_zone, window: { ...window, backfill: false }, now: d.now, log: d.log, chargeReviews, ...(serviceCharges ? { serviceCharges } : {}) }), window);
  const { kept, excluded } = splitExcluded(res.facts, d.config.collect.exclude_accounts, k.id, d.log);
  return { window, res, records: records.length, unreadable: res.unreadable + fetchUnreadable, keep: res.keep?.length ? res.keep : undefined, counted: kept, excluded };
}

/**
 * Store a derive plan: all of its window, or only the days of `slice` (a rebuild step), which then replace what is
 * stored for those days alone. Payment events, cards and account payments carry no window: `undated` stores them.
 */
export async function storeDerived(d: DeriveDeps, k: ConnectorConfig, p: DerivePlan, slice?: DayRange, undated = true): Promise<Derived> {
  const today = isoDay(d.now);
  const t0 = Date.now();
  const window = slice ?? p.window;
  const inside = (day: string) => day >= window.from && day <= window.to;
  const keep = slice ? p.keep?.flatMap((r) => (r.to < slice.from || r.from > slice.to ? [] : [{ from: r.from < slice.from ? slice.from : r.from, to: r.to > slice.to ? slice.to : r.to }])) : p.keep;
  const res = slice ? clip(p.res, slice) : p.res;
  const counted = slice ? p.counted.filter((f) => inside(f.date)) : p.counted;
  const excluded = slice ? p.excluded.filter((f) => inside(f.date)) : p.excluded;
  const unreadable = p.unreadable;
  // A complete read of [from, to] replaces it: stored facts the vendor no longer reports are zeroed.
  // Rows that could not be read make it incomplete, so nothing stored is removed (never erase spend).
  const complete = unreadable === 0;
  if (!complete) d.log({ event: "window_zeroing_skipped", connector: k.id, window, reason: "rows not readable", unreadable });
  const opts = { window: complete ? { ...window, ...(keep?.length ? { except: keep } : {}) } : undefined, log: d.log };
  const w = await upsertFacts(d.db, k.id, k.connector.describe.costType, counted, k.settleDays, today, opts);
  // Excluded line items are kept apart (never counted); the same window rule, so a pattern removed later is undone.
  const x = await upsertFacts(d.db, excludedSource(k.id), k.connector.describe.costType, excluded, k.settleDays, today, opts);
  if (excluded.length || x.removed) d.log({ event: "excluded_written", connector: k.id, facts: excluded.length, net: Math.round(excluded.reduce((a, f) => a + f.net, 0) * 100) / 100, removed: x.removed });
  const held = await upsertHeldCharges(d.db, k.id, res.held, opts);
  // Card charges to services, with their cards, and the payments a vendor account shows (spend/unseen.ts).
  const charges = res.cardCharges ? await upsertCardCharges(d.db, k.id, res.cardCharges, opts) : null;
  const accountPayments = undated && res.accountPayments ? await upsertAccountPayments(d.db, k.id, res.accountPayments, d.log) : null;
  const src = spendSourceCounts(d.config, k.id, counted);
  d.log({ event: "spend_source", connector: k.id, counted: src.counted, payment_only: src.paymentOnly });
  // Rows inserted or changed (a decline read again with a new amount or `attempted`); unchanged rows are not written.
  const paymentEventsWritten = undated ? await upsertPaymentEvents(d.db, k.id, res.paymentEvents) : 0;
  if (undated) await upsertCards(d.db, k.id, res.cards);
  // Usage a source reports per person and model (push sources): replaced for the window, never counted as spend.
  const reportedRows = res.reported ? (slice ? res.reported.filter((u) => inside(u.date)) : res.reported) : null;
  const reported = reportedRows ? await replaceReported(d.db, k.id, window, reportedRows, d.log) : null;
  if (reported) d.log({ event: "reported_written", connector: k.id, from: window.from, to: window.to, ...reported });
  const out: Derived = { facts: res.facts.length, facts_written: w, excluded: excluded.length, held: held.written, held_removed: held.removed, paymentEvents: res.paymentEvents.length, cards: res.cards.length, unparsed: res.unparsed, unreadable, kept: keep?.length ?? 0, records: p.records, gaps: (res.gaps ?? []).filter((g) => !slice || (g.to >= slice.from && g.from <= slice.to)) };
  d.log({ event: "derived", connector: k.id, from: window.from, to: window.to, native: derivable(k)!.native, records: p.records, facts: res.facts.length, ...w, excluded: excluded.length, held: held.written, held_removed: held.removed, ...(charges ? { card_charges: charges.written, card_charges_removed: charges.removed } : {}), ...(accountPayments != null ? { account_payments: accountPayments } : {}), paymentEvents: res.paymentEvents.length, payment_events_written: paymentEventsWritten, cards: res.cards.length, unreadable, ms: Date.now() - t0 });
  return out;
}

/**
 * Rebuild one connector's facts, held charges, payment events and cards for `window` from the raw store, and store
 * them. `fetchUnreadable`: rows the read just before could not store; with any, nothing stored is zeroed. `floor`: book
 * no day before this one (derivePlan).
 */
export async function deriveAndStore(d: DeriveDeps, k: ConnectorConfig, asked: DayRange, fetchUnreadable = 0, floor?: string): Promise<Derived> {
  return storeDerived(d, k, await derivePlan(d, k, asked, fetchUnreadable, undefined, floor));
}

/** A connector's derive (and whether it is native fetch + derive): collectors through rawPair, push sources by their derive alone. */
function derivable(k: ConnectorConfig): { derive: NonNullable<ConnectorConfig["connector"]["derive"]>; native: boolean } | null {
  const pair = rawPair(k.connector);
  if (pair) return pair;
  return k.connector.receive && k.connector.derive ? { derive: k.connector.derive.bind(k.connector), native: true } : null;
}

export interface RederiveOptions extends DeriveDeps {
  /** Only this connector id (default: every enabled connector that collects). */
  source?: string;
  /** Rebuild from this day (default: everything the raw store covers). */
  from?: string;
}

export interface RederiveResult {
  connector: string;
  ranges: DayRange[];
  facts: number;
  revised: number;
  removed: number;
  /** Rows the derives could not use (for them, nothing stored was removed). */
  unreadable: number;
  /** Day ranges the derives could not book yet (CollectOutput.keep): their stored facts stayed. */
  kept: number;
  /** Days the derives had no dollars for (CollectOutput.gaps). */
  gaps: ReadGap[];
  state: "ok" | "skipped";
  reason?: string;
}

/**
 * Rebuild facts and classifications from the raw store alone: for each connector, every range its reads covered (from
 * `from`), through its current rules. Days no read covered are left as they are. No vendor call.
 */
export async function rederive(o: RederiveOptions): Promise<RederiveResult[]> {
  await syncRegistry(o.db, o.config, o.log);
  const out: RederiveResult[] = [];
  const known = o.config.connectors.map((k) => k.id);
  if (o.source && !known.includes(o.source)) throw new Error(`rederive: no connector "${o.source}" in the config (${known.join(", ")})`);
  for (const k of o.config.connectors) {
    if (o.source && k.id !== o.source) continue;
    if (!derivable(k)) continue;
    if (!k.enabled) {
      o.log({ event: "rederive_skipped", connector: k.id, reason: "disabled" });
      out.push({ connector: k.id, ranges: [], facts: 0, revised: 0, removed: 0, unreadable: 0, kept: 0, gaps: [], state: "skipped", reason: "disabled" });
      continue;
    }
    // A push source has no reads (no raw_fetch): it covers its records' arrival days and the days its usage is dated.
    const ranges = (k.connector.receive ? await pushedCoverage(o, k) : await loadCoverage(o.db, k.id))
      .filter((r) => !o.from || r.to >= o.from)
      .map((r) => ({ from: o.from && r.from < o.from ? o.from : r.from, to: r.to }));
    if (!ranges.length) {
      o.log({ event: "rederive_skipped", connector: k.id, reason: "no raw records for these days", from: o.from ?? null });
      out.push({ connector: k.id, ranges: [], facts: 0, revised: 0, removed: 0, unreadable: 0, kept: 0, gaps: [], state: "skipped", reason: "no raw records" });
      continue;
    }
    const r: RederiveResult = { connector: k.id, ranges, facts: 0, revised: 0, removed: 0, unreadable: 0, kept: 0, gaps: [], state: "ok" };
    for (const range of ranges) {
      const x = await deriveAndStore(o, k, range);
      r.facts += x.facts;
      r.revised += x.facts_written.revised;
      r.removed += x.facts_written.removed;
      r.unreadable += x.unreadable;
      r.kept += x.kept;
      r.gaps.push(...x.gaps);
    }
    o.log({ event: "rederive_connector", connector: k.id, ranges, facts: r.facts, revised: r.revised, removed: r.removed });
    out.push(r);
  }
  return out;
}

/**
 * A push source's coverage: from the earliest to the latest of its records' arrival days (raw_record.day) and the
 * days its derived usage is dated. A push can carry usage from before the day it arrived (a point from 23:59 sent at
 * 00:01, or a delayed export), so the arrival days alone would leave that usage out of a rederive.
 */
async function pushedCoverage(o: RederiveOptions, k: ConnectorConfig): Promise<DayRange[]> {
  const arrived = await pushedRange(o.db, k.id);
  const pair = derivable(k);
  if (!arrived.length || !pair) return arrived;
  const records = await loadRaw(o.db, k.id, arrived[0]);
  const out = pair.derive(records, { id: k.id, options: k.options, timeZone: o.config.org.time_zone, window: { ...arrived[0], backfill: false }, now: o.now, log: () => {} });
  const days = [arrived[0].from, arrived[0].to, ...(out.reported ?? []).map((u) => u.date)].sort();
  return [{ from: days[0], to: days[days.length - 1] }];
}

/** Stored facts per connector: rows that are not zero, and their net sum (rederive logs these before and after). */
export async function factTotals(db: Db): Promise<Record<string, { facts: number; net: number }>> {
  const r = await db.query<{ connector: string; n: number; net: number }>(
    "select connector, count(*)::int as n, coalesce(sum(net_amount), 0)::float8 as net from spend_fact where net_amount <> 0 or list_amount <> 0 group by connector order by connector",
  );
  return Object.fromEntries(r.rows.map((x) => [x.connector, { facts: x.n, net: Math.round(x.net * 100) / 100 }]));
}

/** Days one rebuild step books at least (it goes on further back to a day where the totals agree, see safeDays). */
export const REBUILD_STEP_DAYS = 31;
/**
 * Days one rebuild step books at most. With no day where the totals agree within them (a derive that changes the
 * dollars, not only the days they are on), the step books REBUILD_STEP_DAYS: a step never grows with the history.
 */
export const REBUILD_STEP_MAX_DAYS = 62;

export interface RebuildOptions {
  /** Stop before a step the slowest step so far would carry past this (ms on the read loop's clock). */
  deadline: number;
  /** Rebuild only the days before this one: the days from it on are rebuilt already (a pass resumed). */
  below?: string;
  /** Called after each step with the first day rebuilt so far: remember it, so the next run resumes below it. */
  onStep?: (lower: string, step: { kept: number; unreadable: number }) => Promise<void>;
}

export interface RebuildProgress {
  /** Every covered day is rebuilt. */
  done: boolean;
  /** The first day rebuilt so far (the next run resumes below it); null when nothing was covered. */
  lower: string | null;
  /** Covered day ranges this call worked on. */
  ranges: number;
  steps: number;
  facts: number;
  revised: number;
  removed: number;
  unreadable: number;
  kept: number;
  gaps: ReadGap[];
}

/**
 * Days of `p.window` after which a rebuild may stop: the stored facts up to and including the day add up, for each
 * service, to what the new derive books for them (to the cent). The days above are then booked by the new derive, the
 * days up to it keep the stored facts, and no period's dollars are on both sides or on neither: a period the earlier
 * version booked on its first day and the new one spreads (a month of seats) is never cut in two.
 */
async function safeDays(d: DeriveDeps, k: ConnectorConfig, p: DerivePlan): Promise<Set<string>> {
  const cents = new Map<string, Map<string, number>>();
  const add = (day: string, service: string, net: number) => {
    const m = cents.get(day) ?? new Map<string, number>();
    m.set(service, (m.get(service) ?? 0) + Math.round(net * 100));
    cents.set(day, m);
  };
  for (const f of p.counted) add(f.date, f.service, f.net);
  const stored = await d.db.query<{ service_id: string; day: string; net: number }>(
    "select service_id, day::text as day, sum(net_amount)::float8 as net from spend_fact where connector = $1 and day between $2 and $3 group by service_id, day",
    [k.id, p.window.from, p.window.to],
  );
  for (const r of stored.rows) add(r.day, r.service_id, -Number(r.net));
  const diff = new Map<string, number>();
  const out = new Set<string>();
  for (let day = p.window.from; day <= p.window.to; day = addDays(day, 1)) {
    for (const [s, c] of cents.get(day) ?? []) diff.set(s, (diff.get(s) ?? 0) + c);
    if ([...diff.values()].every((c) => c === 0)) out.add(day);
  }
  return out;
}

/**
 * A derive-version rebuild of one connector under a time budget: its covered days, newest first, a step of at least
 * REBUILD_STEP_DAYS at a time, each step stored on its own (stored facts are replaced for its days only). A step ends
 * on a day the totals agree on (safeDays), so the totals are right after every step. When no such day comes within
 * REBUILD_STEP_MAX_DAYS, the step stops at REBUILD_STEP_DAYS, so a step is bounded whatever the dollars do. The first
 * step always runs, so every run moves on; no step starts that the slowest step so far would carry past `deadline`.
 * Newest first, so the days a read has just booked with the new derive are rebuilt first. No vendor call.
 */
export async function rebuildWithin(d: DeriveDeps, k: ConnectorConfig, o: RebuildOptions): Promise<RebuildProgress> {
  const out: RebuildProgress = { done: false, lower: o.below ?? null, ranges: 0, steps: 0, facts: 0, revised: 0, removed: 0, unreadable: 0, kept: 0, gaps: [] };
  const ranges = (await loadCoverage(d.db, k.id))
    .map((r) => ({ range: { from: r.from, to: o.below && r.to >= o.below ? addDays(o.below, -1) : r.to }, loadTo: r.to }))
    .filter((x) => x.range.from <= x.range.to)
    .reverse();
  let slowest = 0;
  for (const { range, loadTo } of ranges) {
    out.ranges++;
    const p = await derivePlan(d, k, range, 0, loadTo);
    const safe = await safeDays(d, k, p);
    let top = p.window.to;
    let first = true;
    while (top >= p.window.from) {
      if (out.steps > 0 && readClock.now() + slowest >= o.deadline) return out;
      const t0 = readClock.now();
      // The step's first day: REBUILD_STEP_DAYS below the top, or further down to a day after one the totals agree on,
      // at most REBUILD_STEP_MAX_DAYS below it. With no such day there, the step stops at REBUILD_STEP_DAYS anyway.
      const least = addDays(top, -(REBUILD_STEP_DAYS - 1));
      const most = addDays(top, -(REBUILD_STEP_MAX_DAYS - 1));
      let from = least;
      while (from > p.window.from && from > most && !safe.has(addDays(from, -1))) from = addDays(from, -1);
      if (from > p.window.from && !safe.has(addDays(from, -1))) from = least;
      if (from < p.window.from) from = p.window.from;
      const x = await storeDerived(d, k, p, { from, to: top }, first);
      // A plan's unreadable rows and kept ranges are counted once, with its first step.
      const once = first ? { kept: p.keep?.length ?? 0, unreadable: p.unreadable } : { kept: 0, unreadable: 0 };
      first = false;
      out.steps++;
      out.facts += x.facts;
      out.revised += x.facts_written.revised;
      out.removed += x.facts_written.removed;
      out.unreadable += once.unreadable;
      out.kept += once.kept;
      out.gaps.push(...x.gaps);
      out.lower = from;
      await o.onStep?.(from, once);
      slowest = Math.max(slowest, readClock.now() - t0);
      top = addDays(from, -1);
    }
  }
  out.done = true;
  return out;
}
