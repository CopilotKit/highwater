import type { ConnectorConfig, SpendConfig } from "../config/index.ts";
import { rawPair } from "../connectors/raw.ts";
import type { CollectOutput, ReadGap } from "../connectors/types.ts";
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

/**
 * Rebuild one connector's facts, held charges, payment events and cards for `window` from the raw store, and store
 * them. `fetchUnreadable`: rows the read just before could not store; with any, nothing stored is zeroed.
 */
export async function deriveAndStore(d: DeriveDeps, k: ConnectorConfig, asked: DayRange, fetchUnreadable = 0): Promise<Derived> {
  const pair = derivable(k);
  if (!pair) throw new Error(`connector ${k.id} does not collect`);
  const today = isoDay(d.now);
  const t0 = Date.now();
  // A vendor that books a closed bill back (rederiveDays): the derive covers at least those last days, and loads records
  // that many days before its window and through today, so a billing period it splits is whole on both sides (Railway:
  // the invoice of the month just ended; the open period, whose days after the window are stored but not yet marked read).
  const back = k.connector.describe.rederiveDays ?? 0;
  const window = back && addDays(today, -back) < asked.from ? { from: addDays(today, -back), to: asked.to } : asked;
  // From the 1st of the window's month: a derive can need the month so far (Depot's allowances are used up from the 1st).
  const records = await loadRaw(d.db, k.id, { from: monthStart(addDays(window.from, -back)), to: back ? today : window.to });
  // A spend source also applies the reviews given in the dashboard (charge_review), after its config's reviewed_charges.
  const chargeReviews = k.connector.reviewedCharges ? await loadChargeReviews(d.db) : undefined;
  const serviceCharges = k.connector.serviceChargesOf ? (await loadCardCharges(d.db, [k.connector.serviceChargesOf(k.options)])).map((c) => ({ day: c.day, amount: Number(c.amount) })) : undefined;
  const res = clip(pair.derive(records, { id: k.id, options: k.options, timeZone: d.config.org.time_zone, window: { ...window, backfill: false }, now: d.now, log: d.log, chargeReviews, ...(serviceCharges ? { serviceCharges } : {}) }), window);
  const unreadable = res.unreadable + fetchUnreadable;
  // A complete read of [from, to] replaces it: stored facts the vendor no longer reports are zeroed.
  // Rows that could not be read make it incomplete, so nothing stored is removed (never erase spend).
  const complete = unreadable === 0;
  if (!complete) d.log({ event: "window_zeroing_skipped", connector: k.id, window, reason: "rows not readable", unreadable });
  const keep = res.keep?.length ? res.keep : undefined;
  const opts = { window: complete ? { ...window, ...(keep ? { except: keep } : {}) } : undefined, log: d.log };
  const { kept, excluded } = splitExcluded(res.facts, d.config.collect.exclude_accounts, k.id, d.log);
  const w = await upsertFacts(d.db, k.id, k.connector.describe.costType, kept, k.settleDays, today, opts);
  // Excluded line items are kept apart (never counted); the same window rule, so a pattern removed later is undone.
  const x = await upsertFacts(d.db, excludedSource(k.id), k.connector.describe.costType, excluded, k.settleDays, today, opts);
  if (excluded.length || x.removed) d.log({ event: "excluded_written", connector: k.id, facts: excluded.length, net: Math.round(excluded.reduce((a, f) => a + f.net, 0) * 100) / 100, removed: x.removed });
  const held = await upsertHeldCharges(d.db, k.id, res.held, opts);
  // Card charges to services, with their cards, and the payments a vendor account shows (spend/unseen.ts).
  const charges = res.cardCharges ? await upsertCardCharges(d.db, k.id, res.cardCharges, opts) : null;
  const accountPayments = res.accountPayments ? await upsertAccountPayments(d.db, k.id, res.accountPayments, d.log) : null;
  const src = spendSourceCounts(d.config, k.id, kept);
  d.log({ event: "spend_source", connector: k.id, counted: src.counted, payment_only: src.paymentOnly });
  // Rows inserted or changed (a decline read again with a new amount or `attempted`); unchanged rows are not written.
  const paymentEventsWritten = await upsertPaymentEvents(d.db, k.id, res.paymentEvents);
  await upsertCards(d.db, k.id, res.cards);
  // Usage a source reports per person and model (push sources): replaced for the window, never counted as spend.
  const reported = res.reported ? await replaceReported(d.db, k.id, window, res.reported, d.log) : null;
  if (reported) d.log({ event: "reported_written", connector: k.id, from: window.from, to: window.to, ...reported });
  const out: Derived = { facts: res.facts.length, facts_written: w, excluded: excluded.length, held: held.written, held_removed: held.removed, paymentEvents: res.paymentEvents.length, cards: res.cards.length, unparsed: res.unparsed, unreadable, kept: keep?.length ?? 0, records: records.length, gaps: res.gaps ?? [] };
  d.log({ event: "derived", connector: k.id, from: window.from, to: window.to, native: pair.native, records: records.length, facts: res.facts.length, ...w, excluded: excluded.length, held: held.written, held_removed: held.removed, ...(charges ? { card_charges: charges.written, card_charges_removed: charges.removed } : {}), ...(accountPayments != null ? { account_payments: accountPayments } : {}), paymentEvents: res.paymentEvents.length, payment_events_written: paymentEventsWritten, cards: res.cards.length, unreadable, ms: Date.now() - t0 });
  return out;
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
