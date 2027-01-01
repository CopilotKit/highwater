import type { SpendConfig } from "../../config/index.ts";
import type { CardRow, ContributorRow, FactRow, PaymentEventRow, ServiceRow } from "../../db.ts";
import type { SourceFreshness } from "../../freshness.ts";
import { actionsFrom, POINT_CHECKS, UNSEEN_CHECK, type AlertRow } from "../../spend/alerts.ts";
import { median, replaySpike, type DailySeries, type DayEval, type Episode } from "../../spend/checks.ts";
import { budgetFor, cardUsedShare, declineAmount, isSettled, isZeroDecline, paymentLevel, type DeclineRule } from "../../spend/evaluate.ts";
import { checkName, routeFor } from "../../spend/messages.ts";
import { isExcludedSource } from "../../spend/exclusions.ts";
import { buildSeries, contributorKey, contributorOwner, denseDays, keyService, serviceKey, monthProjection, monthToDate, trendChecked, type ScopedSeries, type SeriesSet } from "../../spend/series.ts";
import { unseenAlertText, unseenCardLabel, unseenTitle } from "../../spend/unseen.ts";
import { localDays, localToday } from "../../local-day.ts";
import { addDays, addMonths, daysInMonth, fmtDay, monthEnd, monthStart } from "../../time.ts";
import { Level, type LevelValue } from "../../types.ts";
import { cardLevel, kindOrder, weekStart } from "../model.ts";
import type { ExcludedSpend, PersonalCharge } from "../../db.ts";
import type { ServiceProfile, SpendRead } from "../queries.ts";
import { CASH_BASES } from "../../connectors/types.ts";
import { PAYMENT_KINDS, rollupContributors, type Rollup } from "../rollup.ts";
import { COLORS, money, SERVICE_COLORS, SERVICE_TAIL_COLORS, stackHeight } from "./html.ts";

export { compactUsd } from "./html.ts";

/**
 * v2's numbers, laid out the way the approved prototype shows them. Pure: no I/O. Amounts are net (the
 * bill); a service counts its primary source only (series.ts). Every day is a local calendar date: vendor
 * days are moved onto the local calendar once, in context(), by local-day.ts.
 */

/** Rows each list shows before "Show all (N)" (the prototype's lengths). */
export const CAP = { services: 10, movers: 7, roots: 7, children: 12, lineItems: 12, childItems: 3, tabs: 8, alerts: 25 } as const;
/** Point checks have their own sections (payments, cards, sources); the rest are spend anomalies. */
const BAD_PAYMENTS = new Set(["failed", "declined", "past_due"]);

/**
 * The first day v2 reads for a page on `month` (its first day; default the current month) over `span` months: the
 * start of the period before the range (what Top movers compare with), or two calendar months before the month (the
 * month-before-last total), or 120 days before today for the spike replay, whichever is earliest.
 */
export function v2WindowStart(today: string, month: string = monthFirst(today), span: Span = 1): string {
  const cal = calendar(today, month);
  return minDay(minDay(cal.m2, periodFor(cal, span).prior.from), addDays(today, -119));
}

// ---- day and month helpers ----

export const monthFirst = monthStart;
const prevMonth = (first: string) => addMonths(first, -1);
export const monthLast = monthEnd;
export const monthName = (first: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(new Date(`${first}T00:00:00Z`));
export const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

type At = Map<string, number>;
const EMPTY: DailySeries = { start: "", days: [], list: [], net: [] };
const atOf = (s: DailySeries, which: "net" | "list" = "net"): At => new Map(s.days.map((d, i) => [d, s[which][i]]));
const sumAt = (at: At, from: string, to: string) => denseDays(from, to).reduce((t, d) => t + (at.get(d) ?? 0), 0);
const sumIdx = (days: string[], values: number[], from: string, to: string) => values.reduce((t, v, i) => (days[i] >= from && days[i] <= to ? t + v : t), 0);

/**
 * The month a v2 page shows and the windows it compares. The current month is shown so far (to today) against the
 * same days of last month; a past month is shown whole against the whole month before it.
 */
export interface Calendar {
  /** The local date today. */
  today: string;
  /** The month shown (its first day), the month before it and the one before that. */
  m0: string;
  m1: string;
  m2: string;
  /** The last day shown: today in the current month, else the month's last day. */
  end: string;
  /** The month shown is the current month, so far. */
  partial: boolean;
  /** The end of the earlier window: last month's days 1..(today's day), clipped to its length, while partial; else its last day. */
  prevEnd: string;
}

export function calendar(today: string, month: string = monthFirst(today)): Calendar {
  const current = monthFirst(today);
  const m0 = monthFirst(month) > current ? current : monthFirst(month);
  const partial = m0 === current;
  const m1 = prevMonth(m0);
  const prevEnd = partial ? minDay(addDays(m1, Number(today.slice(8)) - 1), monthLast(m1)) : monthLast(m1);
  return { today, m0, m1, m2: prevMonth(m1), end: partial ? today : monthLast(m0), partial, prevEnd };
}

/** "2026-11" for a month's first day (the ?month= value). */
export const monthParam = (first: string) => first.slice(0, 7);

/** The ?month= value as a month's first day, or null when it is not a month (YYYY-MM). */
export function parseMonth(v: string | null): string | null {
  return v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? `${v}-01` : null;
}

/** Every month from the first with data to the current one, newest first. */
export function monthsFrom(firstDay: string | null, today: string): string[] {
  const out: string[] = [];
  const stop = firstDay ? monthFirst(firstDay) : monthFirst(today);
  for (let m = monthFirst(today); m >= stop; m = prevMonth(m)) out.push(m);
  return out;
}

// ---- the period: month (?month=), span (?span=1|3|6|12), grain (?grain=day|week|month), basis (?basis=accrued|cash) ----

/** Months the page covers, ending at the month shown. */
export type Span = 1 | 3 | 6 | 12;
/** Day: one bar a day. Week: Monday to Sunday, on the local calendar. Month: calendar months. */
export type Grain = "day" | "week" | "month";
/** Accrued: spend on the day it happened (the totals everywhere else). Cash: card charges and invoices on their posted day. */
export type Basis = "accrued" | "cash";
export const SPANS: readonly Span[] = [1, 3, 6, 12];
export const GRAINS: readonly Grain[] = ["day", "week", "month"];
export const BASES: readonly Basis[] = ["accrued", "cash"];

/** How the page is cut: the span, the chart's grain and basis. Every v2 view reads it from the context. */
export interface View {
  span: Span;
  grain: Grain;
  basis: Basis;
}
export const DEFAULT_VIEW: View = { span: 1, grain: "day", basis: "accrued" };

/** The grain when none is asked: monthly bars from six months on, daily below. */
export const defaultGrain = (span: Span): Grain => (span >= 6 ? "month" : "day");

/** The view a page's query asks for; a value that is not one is the default. */
export function parseView(q: URLSearchParams): View {
  const span = SPANS.find((x) => String(x) === q.get("span")) ?? 1;
  return { span, grain: GRAINS.find((g) => g === q.get("grain")) ?? defaultGrain(span), basis: BASES.find((b) => b === q.get("basis")) ?? "accrued" };
}

/** Some calendar months and the days of them covered: [from, to]. */
export interface Window {
  from: string;
  to: string;
  /** Its months, the newest first. */
  months: string[];
}

/** The days a page covers: `span` months ending at the month shown (to today, in the current month). */
export interface Period extends Window {
  span: Span;
  /**
   * The equal period just before it (the `span` months before its first), what a change over the period compares
   * with. While the month shown is under way it ends on the same day of its last month (clipped to that month's
   * length), so part of a month is compared with the same days: span 1 on Dec 12 is Dec 1–12 against Nov 1–12.
   */
  prior: Window;
}

/** `n` months ending with `newest`, newest first. */
function monthsBack(newest: string, n: number): string[] {
  const out = [newest];
  while (out.length < n) out.push(prevMonth(out[out.length - 1]));
  return out;
}

export function periodFor(cal: Calendar, span: Span): Period {
  const months = monthsBack(cal.m0, span);
  const before = monthsBack(prevMonth(months[months.length - 1]), span);
  const priorTo = cal.partial ? minDay(addDays(before[0], Number(cal.today.slice(8)) - 1), monthLast(before[0])) : monthLast(before[0]);
  return { span, from: months[months.length - 1], to: cal.end, months, prior: { from: before[before.length - 1], to: priorTo, months: before } };
}

const shortMonth = (first: string) => monthName(first).slice(0, 3);

/**
 * A window's short name: "Nov", "Sep–Nov", part of a month by its days: "Dec 1–12" ("Dec 1" on the 1st), "Oct–Dec 12", and with years over 12 months: "Dec 2025–Nov 2026". What Top
 * movers say they compare ("Nov vs Oct", "Sep–Nov vs Jun–Aug").
 */
export function windowName(w: Window): string {
  const newest = w.months[0];
  const oldest = w.months[w.months.length - 1];
  const whole = w.to === monthLast(newest);
  const day = Number(w.to.slice(8));
  if (w.months.length === 1) return whole ? shortMonth(newest) : `${shortMonth(newest)} ${dayRangeShort(newest, w.to)}`;
  // 12 months: the period and the one before it have the same month names, so the years tell them apart.
  if (w.months.length >= 12) {
    const [yo, yn] = [oldest.slice(0, 4), newest.slice(0, 4)];
    const end = `${shortMonth(newest)}${whole ? "" : ` ${day},`} ${yn}`;
    return yo === yn ? `${shortMonth(oldest)}–${end}` : `${shortMonth(oldest)} ${yo}–${end}`;
  }
  return `${shortMonth(oldest)}–${shortMonth(newest)}${whole ? "" : ` ${day}`}`;
}

/** One bar of the chart: local days [from, to]. */
export interface Bucket {
  from: string;
  to: string;
}

/**
 * The chart's buckets over the period: days, weeks (Monday to Sunday; the first is cut at the period's first day, the
 * last at its last) or months. Every day is a local calendar date (context() moved vendor days onto it), so weeks are
 * local, never by UTC day.
 */
export function chartBuckets(p: Period, grain: Grain): Bucket[] {
  if (grain === "day") return denseDays(p.from, p.to).map((d) => ({ from: d, to: d }));
  if (grain === "month") return [...p.months].reverse().map((m) => ({ from: m, to: minDay(monthLast(m), p.to) }));
  const out: Bucket[] = [];
  for (let w = weekStart(p.from); w <= p.to; w = addDays(w, 7)) out.push({ from: maxDay(w, p.from), to: minDay(addDays(w, 6), p.to) });
  return out;
}

/** A card charge pays the same service's invoice days from this many days before it up to its own day. */
export const INVOICE_PAID_WITHIN_DAYS = 62;

/** A payment record: a card charge or an invoice (FactRow fits). */
export type PaymentRecord = Pick<FactRow, "service" | "connector" | "day" | "basis" | "net">;

/**
 * Each service's cash by local day: every card charge on its day, plus every invoice dollar no card charge paid, on the
 * invoice's day. A card charge pays the service's unpaid invoice dollars dated in the INVOICE_PAID_WITHIN_DAYS before it
 * (up to its own day; payInvoices), so an invoice paid by card is counted once, as the charge. An invoice no charge
 * paid (a bank transfer) is cash on its own day. A usage-metered service's cash is the card or invoice payments that
 * paid it (the payment-only facts the totals never count). Excluded line items are left out. A service with neither
 * is absent. Give it every payment record (queries.ts readPayments), not a window: which charge paid which invoice
 * does not depend on the days a page reads.
 */
export function cashByService(records: readonly PaymentRecord[]): Map<string, At> {
  const by = new Map<string, { charges: Map<string, number>; invoices: Map<string, number> }>();
  for (const f of records) {
    if (!f.basis || isExcludedSource(f.connector) || !CASH_BASES.some((b) => b === f.basis)) continue;
    const per = by.get(f.service) ?? { charges: new Map<string, number>(), invoices: new Map<string, number>() };
    const m = f.basis === "charge" ? per.charges : per.invoices;
    m.set(f.day, (m.get(f.day) ?? 0) + Math.round(f.net * 100));
    by.set(f.service, per);
  }
  const out = new Map<string, At>();
  for (const [id, { charges, invoices }] of by) {
    const at: At = new Map();
    const add = (day: string, cents: number) => at.set(day, Math.round(((at.get(day) ?? 0) * 100 + cents)) / 100);
    for (const [day, cents] of charges) add(day, cents);
    const unpaid = new Map([...invoices].filter(([, c]) => c > 0));
    for (const [day, cents] of [...charges].sort(([a], [b]) => a.localeCompare(b))) if (cents > 0) payInvoices(unpaid, day, cents);
    for (const [day, cents] of invoices) add(day, cents > 0 ? (unpaid.get(day) ?? 0) : cents);
    out.set(id, at);
  }
  return out;
}

/**
 * Marks the invoice cents one card charge (`cents` on `day`) paid, in `unpaid` (cents by invoice day, changed in place).
 * Only invoice days from INVOICE_PAID_WITHIN_DAYS before the charge up to its day are eligible. A bill is matched by its
 * amount first: the most recent single invoice day of exactly the charge (an invoice dated when issued), else the most
 * recent calendar month whose unpaid invoice days add up to exactly the charge (an invoice spread over its usage days).
 * With no exact match, the charge pays the eligible days oldest first, up to its amount.
 */
function payInvoices(unpaid: Map<string, number>, day: string, cents: number): void {
  const from = addDays(day, -INVOICE_PAID_WITHIN_DAYS);
  const days = [...unpaid.keys()].filter((d) => d >= from && d <= day && (unpaid.get(d) ?? 0) > 0).sort();
  const single = [...days].reverse().find((d) => unpaid.get(d) === cents);
  if (single) {
    unpaid.set(single, 0);
    return;
  }
  const months = [...new Set(days.map((d) => d.slice(0, 7)))].reverse();
  for (const m of months) {
    const inMonth = days.filter((d) => d.startsWith(m));
    if (inMonth.reduce((t, d) => t + (unpaid.get(d) ?? 0), 0) !== cents) continue;
    for (const d of inMonth) unpaid.set(d, 0);
    return;
  }
  let left = cents;
  for (const d of days) {
    if (left <= 0) break;
    const owed = unpaid.get(d) ?? 0;
    const paid = Math.min(owed, left);
    unpaid.set(d, owed - paid);
    left -= paid;
  }
}

/** Several services' days, added up (the company's cash). */
function sumAts(ats: At[]): At {
  const out: At = new Map();
  for (const at of ats) for (const [d, v] of at) out.set(d, (out.get(d) ?? 0) + v);
  return out;
}

/**
 * Under cash, the services with card charges or invoices but no counted spend in the days read (their usage source has
 * none there): their rows, with an empty accrued series, so the services table adds up to the cash total.
 */
function cashOnly(c: Ctx, cash: Map<string, At> | null, shown: { s: ServiceRow }[]): { s: ServiceRow; x: ScopedSeries }[] {
  if (!cash) return [];
  const has = new Set(shown.map((r) => r.s.id));
  return c.read.services
    .filter((s) => !has.has(s.id) && cash.has(s.id))
    .map((s) => ({ s, x: { scope: { key: serviceKey(s.id), label: s.name, level: "service", service: s.id, category: s.category, owner: s.owner, kind: null }, series: EMPTY, connector: null, name: null, firstSeen: null } }));
}

/** A service whose usage over the chart's period is more than what was charged for it in the period: its bill comes later. */
export interface PaidLater {
  name: string;
  /** Accrued minus cash over the period. */
  amount: number;
}

export interface SpendChart {
  grain: Grain;
  basis: Basis;
  /** Series names and colors, bottom first. */
  keys: { name: string; color: string }[];
  buckets: (Bucket & { values: number[] })[];
  /** The y-axis reaches at least this: the taller of the accrued and the cash chart over the same buckets, so switching basis keeps the scale. */
  yMax: number;
  /** Cash only: services with accrued spend over the buckets that have never had a card charge or invoice: shown by name, never invented. */
  noPayment: string[];
  /** Cash only: services paid before (card or invoice) whose usage over the buckets is not charged yet, by the amount not charged, largest first. */
  paidLater: PaidLater[];
  total: number;
}

/** "Everything else" in a stacked chart. */
const OTHER_KEY = { name: "Everything else", color: COLORS.other };

/** FNV-1a: a small stable number for a string (a tail service's color). */
function hashOf(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * Each service's chart color, by who it is, never by its rank in a view: the services ranked by all-time spend (their
 * profiles; ties by id) take SERVICE_COLORS in order, every other one a SERVICE_TAIL_COLORS color by its id. So one
 * service has the same color under Accrued and Cash and in every period, and the biggest never share one.
 */
export function serviceColors(services: ServiceRow[], profiles: Map<string, ServiceProfile>): Map<string, string> {
  const ranked = [...services].sort((a, b) => (profiles.get(b.id)?.total ?? 0) - (profiles.get(a.id)?.total ?? 0) || a.id.localeCompare(b.id));
  return new Map(ranked.map((s, i) => [s.id, SERVICE_COLORS[i] ?? SERVICE_TAIL_COLORS[hashOf(s.id) % SERVICE_TAIL_COLORS.length]]));
}

/** One basis's stack over `buckets`: each service's days by that basis, its biggest four and everything else. */
function stackOf(c: Ctx, services: ServiceRow[], basis: Basis, buckets: Bucket[], from: string, to: string, cash: Map<string, At>, accrued: (id: string) => At) {
  const rows = services.map((s) => {
    const at = basis === "cash" ? (cash.get(s.id) ?? new Map<string, number>()) : accrued(s.id);
    return { s, at, w: sumAt(at, from, to) };
  });
  const ranked = rows.filter((r) => r.w !== 0).sort((a, b) => b.w - a.w || a.s.name.localeCompare(b.s.name));
  const top = ranked.slice(0, 4);
  const rest = ranked.slice(top.length);
  return {
    rows,
    keys: [...top.map((r) => ({ name: r.s.name, color: c.colors.get(r.s.id) ?? COLORS.other })), ...(rest.length ? [OTHER_KEY] : [])],
    buckets: buckets.map((b) => ({ ...b, values: [...top.map((r) => sumAt(r.at, b.from, b.to)), ...(rest.length ? [rest.reduce((t, r) => t + sumAt(r.at, b.from, b.to), 0)] : [])] })),
    total: ranked.reduce((t, r) => t + r.w, 0),
  };
}

/**
 * The spend chart for `services` (default every service) over the page's period, at its grain and basis: per bucket, the
 * biggest four services over the buckets and everything else, by the basis asked. Accrued reads each service's counted
 * series; cash reads cashByService. Both bases are stacked so the y-axis (yMax) is the same for either; colors come
 * from the service (serviceColors). Under cash, a service with usage over the period is "no payment data" only when it
 * has never been paid (its all-time profile), else "paid later" by what is not charged yet.
 */
export function spendChart(c: Ctx, services: ServiceRow[] = c.read.services): SpendChart {
  const { grain, basis } = c.view;
  const buckets = chartBuckets(c.period, grain);
  const from = buckets[0]?.from ?? c.cal.m0;
  const to = buckets[buckets.length - 1]?.to ?? c.cal.end;
  const accrued = (id: string) => atOf(c.set.all.get(`service:${id}`)?.series ?? EMPTY);
  const cash = c.cash;
  const shown = stackOf(c, services, basis, buckets, from, to, cash, accrued);
  const other = stackOf(c, services, basis === "cash" ? "accrued" : "cash", buckets, from, to, cash, accrued);
  const peak = (s: { buckets: { values: number[] }[] }) => Math.max(0, ...s.buckets.map((b) => stackHeight(b.values)));
  const paidEver = (id: string) => (c.profiles.get(id)?.paid ?? false) || cash.has(id);
  const usage = shown.rows.map((r) => ({ r, accrued: sumAt(accrued(r.s.id), from, to) }));
  const noPayment = basis === "cash" ? usage.filter((u) => u.accrued !== 0 && !paidEver(u.r.s.id)).map((u) => u.r.s.name).sort((a, b) => a.localeCompare(b)) : [];
  const paidLater =
    basis === "cash"
      ? usage
          .filter((u) => paidEver(u.r.s.id))
          .map((u) => ({ name: u.r.s.name, amount: u.accrued - u.r.w }))
          .filter((p) => Math.round(p.amount) >= 1)
          .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name))
      : [];
  return { grain, basis, keys: shown.keys, buckets: shown.buckets, yMax: Math.max(peak(shown), peak(other)), noPayment, paidLater, total: shown.total };
}

// ---- kinds ----

const KIND_PLURAL: Record<string, string> = { org: "orgs", account: "accounts", project: "projects", repo: "repos", sku: "SKUs", key: "keys", seat: "seats", card: "cards", other: "other" };
const KIND_ONE: Record<string, string> = { sku: "SKU" };
export const kindOne = (k: string) => KIND_ONE[k] ?? k;
export const kindMany = (k: string, n = 2) => (n === 1 ? kindOne(k) : (KIND_PLURAL[k] ?? `${k}s`));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The most common kind among some nodes (ties: outermost first). */
function mainKind(nodes: ContributorRow[]): string | null {
  const n = new Map<string, number>();
  for (const c of nodes) n.set(c.kind, (n.get(c.kind) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1] || kindOrder(a[0]) - kindOrder(b[0]))[0]?.[0] ?? null;
}

// ---- what every page reads ----

export interface V2Read {
  read: SpendRead;
  alerts: AlertRow[];
  events: PaymentEventRow[];
  cards: CardRow[];
  fresh: SourceFreshness[];
  /** Each connector's first day of stored spend (a vendor day): before it, its data is missing, not zero. */
  coverage: Map<string, string>;
  /** Each service's all-time profile (queries.ts readServiceProfiles): its chart color and whether it has ever been paid. */
  profiles: Map<string, ServiceProfile>;
}

/** The shared context: the read plus the series built from it. */
export interface Ctx extends V2Read {
  config: SpendConfig;
  today: string;
  cal: Calendar;
  set: SeriesSet;
  /** The months with data, newest first: the month selector's list. */
  months: string[];
  /** The connectors whose facts a service counts (its primary source, or every source when it has none). */
  sourcesOf: (svc: ServiceRow) => string[];
  /** How the page is cut (span, grain, basis) and the days it covers. */
  view: View;
  period: Period;
  /** Each service's cash by local day (cashByService over every payment record). */
  cash: Map<string, At>;
  /** Each service's chart color, the same on every page, period and basis (serviceColors). */
  colors: Map<string, string>;
  /** The registered service ids, for keyService over every alert. */
  serviceIds: ReadonlySet<string>;
}

/**
 * The page's context at `now` for `month` (its first day; default, or a month without data: the current month).
 * "today" is the local date in the org time zone, and every vendor day read (facts, alert days, first-seen days,
 * each source's first day) is moved onto the local calendar by the one rule in local-day.ts, so today, this week
 * and month to date are local. The stored data is untouched; this is how it is shown.
 */
export function context(config: SpendConfig, r: V2Read, now: Date, month?: string | null, view: View = DEFAULT_VIEW): Ctx {
  const tz = config.org.time_zone;
  const today = localToday(now, tz);
  const local = localDays(tz, today);
  const opt = (d: string | null) => (d == null ? null : local(d));
  const read: SpendRead = {
    services: r.read.services,
    contributors: r.read.contributors.map((c) => ({ ...c, firstSeen: opt(c.firstSeen) })),
    facts: r.read.facts.map((f) => ({ ...f, day: local(f.day) })),
  };
  // Cash pairs every payment record, not the window's (cashByService); without them, the window's facts.
  const cash = cashByService((r.read.payments ?? r.read.facts).map((f) => ({ ...f, day: local(f.day) })));
  const alerts = r.alerts.map((a) => ({ ...a, openedOn: local(a.openedOn), lastFlaggedOn: local(a.lastFlaggedOn), closedOn: opt(a.closedOn), actionOn: opt(a.actionOn), lastSentDay: opt(a.lastSentDay) }));
  const coverage = new Map([...r.coverage].map(([id, d]) => [id, local(d)]));
  const months = monthsFrom([...coverage.values()].sort()[0] ?? null, today);
  const seen = new Map<string, Set<string>>();
  for (const f of read.facts) if (!isExcludedSource(f.connector)) seen.set(f.service, (seen.get(f.service) ?? new Set<string>()).add(f.connector));
  const sourcesOf = (svc: ServiceRow) => (svc.primaryConnector ? [svc.primaryConnector] : [...(seen.get(svc.id) ?? [])]);
  const cal = calendar(today, month && months.includes(month) ? month : undefined);
  return { ...r, read, cash, alerts, coverage, config, today, cal, months, sourcesOf, view, period: periodFor(cal, view.span), colors: serviceColors(read.services, r.profiles), serviceIds: new Set(read.services.map((s) => s.id)), set: buildSeries(config, read.services, read.contributors, read.facts, today) };
}

/**
 * When a window from `from` starts before any of `sources` has data: their first day of data (the earliest of them).
 * A change against that window would compare with nothing, so it is shown as "n/a (no data before <day>)", never as a
 * multiple. null as soon as one source has data from `from` or earlier (or none of them has any data at all): a
 * source that started later (a new connector) never marks a total that other sources already cover.
 */
export function gapSince(c: Ctx, sources: Iterable<string>, from: string): string | null {
  let earliest: string | null = null;
  for (const id of sources) {
    const firstDay = c.coverage.get(id);
    if (firstDay && (!earliest || firstDay < earliest)) earliest = firstDay;
  }
  return earliest && earliest > from ? earliest : null;
}

/** The gap of some lines together: only when every one of them has one (the earliest), else null. */
export function jointGap(gaps: (string | null)[]): string | null {
  if (!gaps.length || gaps.some((g) => g == null)) return null;
  return gaps.reduce<string | null>((a, g) => (a == null || (g != null && g < a) ? g : a), null);
}

/** Every source some service counts: what the company totals are made of. */
const countedSources = (c: Ctx) => new Set(c.read.services.flatMap((s) => c.sourcesOf(s)));

/** A service's total over the days shown (the month so far, or the whole month). */
const periodOf = (c: Ctx, id: string) => sumAt(atOf(c.set.all.get(`service:${id}`)?.series ?? EMPTY), c.cal.m0, c.cal.end);

const isLive = (a: AlertRow) => a.state === "open" || a.state === "acknowledged";
const isSpend = (a: AlertRow) => !POINT_CHECKS.has(a.check);
const worstFirst = (a: AlertRow, b: AlertRow) => b.level - a.level || a.openedOn.localeCompare(b.openedOn) || a.scopeLabel.localeCompare(b.scopeLabel);
/** Whether an alert is on a service or one of its contributors: the service its scope key names exactly (series.ts keyService). */
const ofService = (c: Ctx, a: AlertRow, id: string) => keyService(c.serviceIds, a.scopeKey) === id;
const personName = (config: SpendConfig, id: string | null) => (id ? (config.people[id]?.name ?? id) : null);

export interface PaymentProblem {
  event: PaymentEventRow;
  /** The amount shown: for a decline, what the merchant tried (evaluate.ts declineAmount), null when unknown. */
  amount: number | null;
  settled: boolean;
  /** Failing (critical), watch (a small card decline, warn; a limit notice, urgent), or settled by a later payment (ok). */
  level: LevelValue;
  /**
   * The card as shown: for an admin, its last four, name and holder; for anyone else, null when the event names a last
   * four or holder (both admin only, as on the alerts), else the card the source gave.
   */
  card: string | null;
}

function cardShown(e: PaymentEventRow, admin: boolean): string | null {
  if (!e.cardLast4 && !e.cardholder) return e.card;
  if (!admin) return null;
  return `${unseenCardLabel({ card: e.card, cardLast4: e.cardLast4 })} (${e.cardholder ?? "holder unknown"})`;
}

/** Every payment event but a success and a card check (a decline that tried $0.00, isZeroDecline: not a failed payment). */
function paymentProblems(events: PaymentEventRow[], rule: DeclineRule, admin: boolean): PaymentProblem[] {
  return events
    .filter((e) => e.type !== "succeeded" && !isZeroDecline(e))
    .map((event) => {
      const settled = isSettled(event, events);
      return { event, amount: declineAmount(event), settled, level: settled ? Level.OK : BAD_PAYMENTS.has(event.type) ? paymentLevel(event, events, rule) : Level.URGENT, card: cardShown(event, admin) };
    })
    .sort((a, b) => b.level - a.level || b.event.seenAt.getTime() - a.event.seenAt.getTime());
}

export interface CardLine {
  card: CardRow;
  used: number | null;
  spent: number | null;
  level: LevelValue;
  serviceName: string | null;
}

function cardLines(c: Ctx): CardLine[] {
  const names = new Map(c.read.services.map((s) => [s.id, s.name]));
  return c.cards
    .map((card) => {
      const used = cardUsedShare(card);
      return { card, used, spent: card.limit != null && card.available != null ? card.limit - card.available : null, level: cardLevel(c.config, used), serviceName: card.serviceId ? (names.get(card.serviceId) ?? card.serviceId) : null };
    })
    .sort((a, b) => (b.used ?? -1) - (a.used ?? -1) || a.card.name.localeCompare(b.card.name));
}

/** A service's worst open spend alert. How it is paid (cards, payment problems) is on the payment health page only. */
export interface Status {
  level: LevelValue;
  text: string;
}

function serviceStatus(c: Ctx, svc: ServiceRow): Status {
  const out: Status[] = [];
  const live = c.alerts.filter((a) => isLive(a) && ofService(c, a, svc.id)).sort(worstFirst);
  if (live[0]) out.push({ level: live[0].level, text: `${checkName(live[0].check)} open since ${fmtDay(live[0].openedOn)}${live.length > 1 ? ` (+${live.length - 1})` : ""}` });
  return out.sort((a, b) => b.level - a.level)[0] ?? { level: Level.OK, text: "OK" };
}

/** Days the spike check flags on a series (replayed with people's actions), and the newest episode. */
export interface Spikes {
  flagged: Map<string, DayEval>;
  current: Episode | null;
}

/**
 * The spike days and newest episode of a series (the service and contributors pages). None on a card or invoice billed
 * scope: the spike check does not run there (series.ts trendChecked, the rule evaluateTrends uses).
 */
function spikesOf(c: Ctx, x: ScopedSeries | undefined, floor: number): Spikes {
  if (!x || !trendChecked(c.read.services, x.scope)) return { flagged: new Map(), current: null };
  const eps = replaySpike(x.scope, x.series, c.config.checks, floor, actionsFrom(c.alerts).get(`spike|${x.scope.key}`) ?? [], c.today);
  const flagged = new Map<string, DayEval>();
  for (const e of eps) for (const d of e.days) flagged.set(d.day, d);
  return { flagged, current: eps[eps.length - 1] ?? null };
}

// ---- overview ----

export interface Banner {
  level: LevelValue;
  title: string;
  detail: string;
  /** Link to the full list. */
  more: { href: string; text: string } | null;
}

/** A root contributor's spend over the period and over the equal period before it. */
export interface Mover {
  name: string;
  where: string;
  /** Over the period shown. */
  now: number;
  /** Over the equal period before it (Period.prior). */
  before: number;
  /** The source's first day when the earlier period starts before it (the change is "n/a"), else null. */
  gap: string | null;
  /** Per day over the period. */
  trend: number[];
}

export interface ServiceLineV2 {
  id: string;
  name: string;
  costType: string;
  counts: string;
  /** Spend over the period (the month shown, or the span's months ending with it). */
  total: number;
  /** Spend over the equal period before it (Period.prior). */
  before: number;
  /** The source's first day when the earlier period starts before it (the change is "n/a"), else null. */
  gap: string | null;
  /** Against the month's budget: the month shown's spend. */
  budget: { monthly: number; used: number } | null;
  status: Status;
  /** Span over one month: each month of the range (newest first), its total and its gap (no data before). */
  months: MonthCell[];
}

/** One earlier month's total in a span's table column; `gap` is the source's first day when the month starts before it. */
export interface MonthCell {
  month: string;
  total: number;
  gap: string | null;
}

/** A service's (or line's) total in each earlier month of the period, newest first: the extra columns a span adds. */
const monthCells = (months: string[], to: string, total: (from: string, to: string) => number, gapOf: (m: string) => string | null): MonthCell[] =>
  months.map((m) => ({ month: m, total: total(m, minDay(monthLast(m), to)), gap: gapOf(m) }));

/** The months a table shows one column each for: every month of a span over one month (newest first), none for one. */
export const spanMonths = (p: Period): string[] => (p.span > 1 ? p.months : []);

/** A total, the one it is compared with, and the gap that makes the comparison "n/a" (null when complete). */
export interface Compared {
  now: number;
  before: number;
  gap: string | null;
}

export interface OverviewV2 {
  cal: Calendar;
  /** How the page is cut, and the days it covers. */
  view: View;
  covers: Period;
  /** The months with data, newest first (the month selector). */
  monthList: string[];
  hasData: boolean;
  banners: Banner[];
  kpi: {
    /** The days shown against the earlier window. */
    period: Compared;
    /** The newest whole day shown (yesterday in the current month, the last day of a past month) and the day before. */
    day: { day: string } & Compared;
    /** The 7 days to the end shown, and the 7 before. */
    week: Compared;
    /** The current month only: the month-end projection against last month. */
    projected: Compared | null;
    /** The current month only: each service's share of the projection, biggest first (what the total is made of). */
    projectedBy: Projection[];
    /** A past month only: its daily average against the month before's. */
    average: Compared | null;
    /** The month before, whole, against the one before it. */
    lastMonth: Compared;
    /** Span over one month: the whole range's total, and the first day of data when the range starts before it. */
    range: { from: string; to: string; total: number; gap: string | null } | null;
  };
  /** The spend chart, at the grain and on the basis asked. */
  chart: SpendChart;
  topCategory: { name: string; share: number } | null;
  movers: Mover[];
  /** The period's weeks (Monday to Sunday, cut at its ends), newest first. */
  weeks: { from: string; to: string; total: number; share: number | null }[];
  /** The period's months, oldest first, and the projection. `missing`: a source starts after the month began (its first day), so the total is incomplete; else null. */
  months: { label: string; total: number; projected: boolean; missing: string | null }[];
  /** Every service, biggest over the days shown first. */
  services: ServiceLineV2[];
  serviceCount: number;
  /** A budget applies to at least one service row: only then is the budget column shown. */
  showBudget: boolean;
  budgetWarnAt: number;
  /** The admin-only parts (AdminOverview), or null for anyone else: then nothing of them was read or is shown. */
  admin: AdminOverview | null;
}

/**
 * What only an admin sees on the overview (web.auth.authorized_admins; the viewer flag comes from the server-side session, never
 * the request). One home: the next admin-only overview part is a new field here, read in v2/index.ts readAdminParts and
 * drawn in views.ts adminSections. (The per-person Claude Code rows are not here: they live on the Claude Team service
 * page, claude-code.ts ClaudeCodeSection.people, drawn in views.ts claudeCodeView.)
 */
export interface AdminOverview {
  /** Everything an exclusion rule kept out over the period (one row, never counted), and per month of a span (spanMonths, newest first); null when none. */
  excluded: (ExcludedSpend & { months: number[] }) | null;
  /** Personal-looking card charges over the days shown, by cardholder, biggest total first. */
  personal: PersonalGroup[];
  /** Charges a person reviewed (config reviewed_charges, or marked as company here) posted over the days shown: never listed as personal-looking. */
  reviewedCount: number;
  /** Each personal-looking charge can be marked as company here (the [X], dashboard/review.ts)... */
  reviews: boolean;
  /** ...except those the config's reviewed_charges decide (they win over a click, so they get no [X]). */
  decided: ReadonlySet<string>;
}

/** The admin-only reads for a period, as read: excluded per month of the period (newest first, as Period.months), the rest over the period. */
export interface AdminReads {
  excluded: ExcludedSpend[];
  /** The personal-looking charges and those reviewed as business, REFUND_WINDOW_DAYS around the period (to match refunds; personalByHolder lists the period only). */
  personal: PersonalCharge[];
  /** The days whose personal-looking charges are listed (default the period's). */
  shown?: { from: string; to: string };
  reviewedCount: number;
  /** AdminOverview.reviews. */
  reviews?: boolean;
  /** The ids the config's reviewed_charges name (AdminOverview.decided). */
  decided?: string[];
}

/** The admin-only parts from their reads. */
export function adminOverview(period: Period, r: AdminReads): AdminOverview {
  const all = mergeExcluded(r.excluded);
  return {
    excluded: all.reasons.length ? { ...all, months: period.span > 1 ? r.excluded.map((x) => x.total) : [] } : null,
    personal: personalByHolder(r.personal, r.shown ?? period),
    reviewedCount: r.reviewedCount,
    reviews: r.reviews ?? false,
    decided: new Set(r.decided ?? []),
  };
}

/**
 * One cardholder's personal-looking charges. `holder` is "unknown (card ••5858)" when the card has no known holder.
 * `charges` holds the rows listed, refunds and credits (negative amounts) too; a charge and its full refund are removed
 * (withoutFullRefunds). `count` counts the charges only, `refunds` the rest.
 */
export interface PersonalGroup {
  holder: string;
  known: boolean;
  total: number;
  count: number;
  refunds: number;
  charges: PersonalCharge[];
}

/** A full refund cancels its charge when it posts on or up to this many days after it. */
export const REFUND_WINDOW_DAYS = 30;

/**
 * The rows less each charge that a full refund cancels, and that refund: same card and merchant, the same amount, the
 * refund posted on or up to REFUND_WINDOW_DAYS days after the charge. Refunds are taken oldest first, and each cancels at
 * most one charge, the earliest it can: so every pair that can be matched is. A refund that cancels no charge is part of
 * a charge reviewed as business (and left out with it) when it is on the same card and merchant, posted on or up to
 * REFUND_WINDOW_DAYS days after that charge, and no larger than what that charge has not had refunded yet (the earliest
 * such charge takes it).
 */
function withoutFullRefunds(rows: PersonalCharge[]): PersonalCharge[] {
  const cents = (n: number) => Math.round(n * 100);
  const same = (a: PersonalCharge, b: PersonalCharge) => a.card === b.card && a.cardLast4 === b.cardLast4 && a.merchant === b.merchant;
  const gone = new Set<PersonalCharge>();
  const left = new Map<PersonalCharge, number>(); // a business charge's cents not yet refunded
  const refunds = rows.filter((r) => r.amount < 0).sort((a, b) => a.day.localeCompare(b.day));
  for (const r of refunds) {
    const charge = rows
      .filter((c) => c.amount > 0 && !gone.has(c) && same(c, r) && cents(c.amount) === -cents(r.amount) && c.day <= r.day && addDays(c.day, REFUND_WINDOW_DAYS) >= r.day)
      .sort((a, b) => a.day.localeCompare(b.day))[0];
    if (charge) {
      gone.add(charge).add(r);
      continue;
    }
    const business = rows
      .filter((c) => c.amount > 0 && c.reviewed && !gone.has(c) && same(c, r) && (left.get(c) ?? cents(c.amount)) >= -cents(r.amount) && c.day <= r.day && addDays(c.day, REFUND_WINDOW_DAYS) >= r.day)
      .sort((a, b) => a.day.localeCompare(b.day))[0];
    if (business) {
      left.set(business, (left.get(business) ?? cents(business.amount)) + cents(r.amount));
      gone.add(r);
    }
  }
  return rows.filter((r) => !gone.has(r));
}

/**
 * Charges grouped by cardholder (unknown holders by card), biggest total first, each group oldest charge first. A charge
 * and its full refund are left out (withoutFullRefunds); a partial refund stays a row and nets its group's total.
 * Refunds are matched against every row read, then only the rows to list are kept: those not reviewed as business
 * (PersonalCharge.reviewed: a refund of a reviewed charge goes with it) and, with `within`, posted in those days (the
 * read reaches REFUND_WINDOW_DAYS around them, so a pair across the edge goes in both periods).
 */
export function personalByHolder(rows: PersonalCharge[], within?: { from: string; to: string }): PersonalGroup[] {
  const by = new Map<string, PersonalGroup>();
  for (const r of withoutFullRefunds(rows)) {
    if (r.reviewed || (within && (r.day < within.from || r.day > within.to))) continue;
    const holder = r.cardholder ?? `unknown (card ••${r.cardLast4 ?? r.card ?? "?"})`;
    const g = by.get(holder) ?? { holder, known: r.cardholder != null, total: 0, count: 0, refunds: 0, charges: [] };
    g.total += r.amount;
    if (r.amount < 0) g.refunds++;
    else g.count++;
    g.charges.push(r);
    by.set(holder, g);
  }
  for (const g of by.values()) g.charges.sort((a, b) => a.day.localeCompare(b.day) || a.merchant.localeCompare(b.merchant));
  return [...by.values()].sort((a, b) => b.total - a.total || a.holder.localeCompare(b.holder));
}

/** The overview. `admin`: the admin-only reads when the viewer is an admin, else null (nothing admin-only is shown). */
export function overviewV2(c: Ctx, admin: AdminReads | null = null): OverviewV2 {
  const { cal, set, config, period } = c;
  const { end } = cal;
  const company = set.all.get("company")?.series ?? EMPTY;
  // Cash (as charged): the tiles, the week and month totals and the services table are each service's card charges
  // and invoices (cashByService), as the chart is; Top movers and the projection stay accrued (they are about usage).
  const cash = c.view.basis === "cash" ? c.cash : null;
  const at = cash ? sumAts([...cash.values()]) : atOf(company);
  const svcSeries = c.read.services.map((s) => ({ s, x: set.all.get(`service:${s.id}`) })).filter((r): r is { s: ServiceRow; x: ScopedSeries } => r.x != null);
  const svcAt = (s: ServiceRow, x: ScopedSeries) => (cash ? (cash.get(s.id) ?? new Map<string, number>()) : atOf(x.series));
  const everySource = countedSources(c);

  const mtd = sumAt(at, cal.m0, end);
  const cats = [...set.all.values()].filter((x) => x.scope.level === "category").map((x) => ({ name: x.scope.label, at: atOf(x.series) }));
  // The top category's share is of accrued spend: under cash it is not shown (its share of the card total would mix bases).
  const topCat = cash ? undefined : cats.map((k) => ({ ...k, mtd: sumAt(k.at, cal.m0, end) })).sort((a, b) => b.mtd - a.mtd)[0];

  // Top movers: root contributors (a repo, a project, an account) of metered services, the period against the
  // equal period before it. Card and invoice charges land once a month, so they would always read as +/-100%.
  const { prior } = period;
  const rMov = rollupContributors(c.read.services, c.read.contributors, c.read.facts, prior.from, period.to, undefined, PAYMENT_KINDS);
  const svcById = new Map(c.read.services.map((s) => [s.id, s]));
  const periodStart = rMov.days.indexOf(period.from);
  const movers = [...rMov.net.entries()]
    .map(([id, v]) => ({ node: rMov.byId.get(id), v }))
    .filter((r): r is { node: ContributorRow; v: number[] } => r.node != null && r.node.parent == null && svcById.get(r.node.service)?.costType === "metered")
    .map(({ node, v }): Mover => {
      const svc = svcById.get(node.service);
      return {
        name: node.name,
        where: `${svc?.name ?? node.service} · ${kindOne(node.kind)}`,
        now: sumIdx(rMov.days, v, period.from, period.to),
        before: sumIdx(rMov.days, v, prior.from, prior.to),
        gap: svc ? gapSince(c, c.sourcesOf(svc), prior.from) : null,
        trend: periodStart < 0 ? [] : v.slice(periodStart),
      };
    })
    .filter((m) => m.now + m.before > 0)
    .sort((a, b) => Math.abs(b.now - b.before) - Math.abs(a.now - a.before) || a.name.localeCompare(b.name));

  const weeks = chartBuckets(period, "week")
    .reverse()
    .map(({ from, to }) => {
      const total = sumAt(at, from, to);
      return { from, to, total, share: topCat && total > 0 ? sumAt(topCat.at, from, to) / total : null };
    });

  // The current month only: each service projected the way it is billed (projectService), summed.
  const projectedBy = cal.partial && !cash ? svcSeries.map((r) => projectService(c, r.s, r.x.series)).sort((a, b) => b.value - a.value || a.id.localeCompare(b.id)) : [];
  const projected = cal.partial && !cash ? projectedBy.reduce((t, p) => t + p.value, 0) : null;
  const lastMonth = sumAt(at, cal.m1, monthLast(cal.m1));
  const monthBefore = sumAt(at, cal.m2, monthLast(cal.m2));
  const months = [
    ...[...period.months].reverse().map((m) => ({ label: m === cal.m0 && cal.partial ? `${monthName(m)} ${dayRangeShort(m, end)}` : monthName(m), total: sumAt(at, m, minDay(monthLast(m), end)), projected: false, missing: gapSince(c, everySource, m) })),
    ...(projected == null ? [] : [{ label: `${monthName(cal.m0)}, projected`, total: projected, projected: true, missing: null }]),
  ];

  // Distinct line items of each kind that spent over the days shown, per service: a SKU used by 34 repos is one SKU.
  const rMonth = rollupContributors(c.read.services, c.read.contributors, c.read.facts, cal.m0, end, undefined, PAYMENT_KINDS);
  const counts = new Map<string, Map<string, Set<string>>>();
  for (const [id, v] of rMonth.net) {
    const node = rMonth.byId.get(id);
    if (!node || !v.some((x) => x !== 0)) continue;
    const m = counts.get(node.service) ?? new Map<string, Set<string>>();
    m.set(node.kind, (m.get(node.kind) ?? new Set<string>()).add(node.name));
    counts.set(node.service, m);
  }
  const countText = (id: string) =>
    [...(counts.get(id) ?? new Map<string, Set<string>>()).entries()]
      .sort((a, b) => kindOrder(a[0]) - kindOrder(b[0]))
      .map(([k, names]) => `${names.size} ${kindMany(k, names.size)}`)
      .join(" · ");

  const lines = [...svcSeries, ...cashOnly(c, cash, svcSeries)]
    .map(({ s, x }): ServiceLineV2 => {
      const sat = svcAt(s, x);
      // A budget is on spend as it accrues, whichever basis the table shows.
      const smtd = sumAt(atOf(x.series), cal.m0, end);
      const sources = c.sourcesOf(s);
      const b = budgetFor(config, x);
      return {
        id: s.id,
        name: s.name,
        costType: s.costType,
        counts: countText(s.id),
        total: sumAt(sat, period.from, period.to),
        before: sumAt(sat, period.prior.from, period.prior.to),
        gap: gapSince(c, sources, period.prior.from),
        budget: b ? { monthly: b.monthly, used: b.monthly > 0 ? smtd / b.monthly : 0 } : null,
        status: serviceStatus(c, s),
        months: monthCells(spanMonths(period), period.to, (f, t) => sumAt(sat, f, t), (m) => gapSince(c, sources, m)),
      };
    })
    .filter((l) => l.total !== 0 || l.before !== 0 || l.status.level > Level.OK)
    .sort((a, b) => b.total - a.total || b.before - a.before || a.name.localeCompare(b.name));

  const dayShown = cal.partial ? addDays(end, -1) : end;
  const days = daysInMonth(cal.m0);
  return {
    cal,
    view: c.view,
    covers: period,
    monthList: c.months,
    hasData: company.days.length > 0 || at.size > 0,
    banners: banners(c),
    kpi: {
      period: { now: mtd, before: sumAt(at, cal.m1, cal.prevEnd), gap: gapSince(c, everySource, cal.m1) },
      day: { day: dayShown, now: at.get(dayShown) ?? 0, before: at.get(addDays(dayShown, -1)) ?? 0, gap: gapSince(c, everySource, addDays(dayShown, -1)) },
      week: { now: sumAt(at, addDays(end, -6), end), before: sumAt(at, addDays(end, -13), addDays(end, -7)), gap: gapSince(c, everySource, addDays(end, -13)) },
      projected: projected == null ? null : { now: projected, before: lastMonth, gap: gapSince(c, everySource, cal.m1) },
      projectedBy,
      average: cal.partial ? null : { now: mtd / days, before: lastMonth / daysInMonth(cal.m1), gap: gapSince(c, everySource, cal.m1) },
      lastMonth: { now: lastMonth, before: monthBefore, gap: gapSince(c, everySource, cal.m2) },
      range: period.span > 1 ? { from: period.from, to: period.to, total: sumAt(at, period.from, period.to), gap: gapSince(c, everySource, period.from) } : null,
    },
    chart: spendChart(c),
    topCategory: topCat && mtd > 0 ? { name: topCat.name, share: topCat.mtd / mtd } : null,
    movers,
    weeks,
    months,
    services: lines,
    serviceCount: c.read.services.length,
    showBudget: lines.some((l) => l.budget != null),
    budgetWarnAt: config.checks.budget.warn_at,
    admin: admin ? adminOverview(period, admin) : null,
  };
}

/** A card or invoice service charged on at least this many days last month is billed as it goes (prepaid top-ups). */
export const FREQUENT_CHARGE_DAYS = 4;

/**
 * One service's month-end projection for the current month, by how it is billed. Metered usage: month to date plus
 * the last 7 days' average for the days left (monthProjection). A card or invoice service charged often last month
 * (top-ups): this month's own daily rate. One charged once or twice a month: last month's total, never below what
 * is already charged. A monthly charge in the last 7 days is never multiplied by the days left.
 */
export function projectService(c: Ctx, svc: ServiceRow, series: DailySeries): Projection {
  const { today, cal } = c;
  const at = atOf(series);
  const mtd = sumAt(at, cal.m0, today);
  const of = (value: number, how: Projection["how"]): Projection => ({ id: svc.id, name: svc.name, how, mtd, value });
  if (svc.costType === "metered") return series.days.includes(today) ? of(monthProjection(series, today), "run rate") : of(mtd, "month so far");
  const lastMonthDays = denseDays(cal.m1, monthLast(cal.m1));
  const chargeDays = lastMonthDays.filter((d) => (at.get(d) ?? 0) !== 0).length;
  if (chargeDays >= FREQUENT_CHARGE_DAYS) return of((mtd / Number(today.slice(8))) * daysInMonth(cal.m0), "daily rate");
  return of(Math.max(mtd, sumAt(at, cal.m1, monthLast(cal.m1))), "last month's bill");
}

/**
 * One service's share of the month-end projection, and how it was made: "run rate" (metered: the last 7 days, the
 * 1st left out, for the days left), "month so far" (metered with no data today), "daily rate" (card or invoice
 * top-ups: this month's own rate) or "last month's bill" (charged once or twice a month).
 */
export interface Projection {
  id: string;
  name: string;
  how: "run rate" | "month so far" | "daily rate" | "last month's bill";
  mtd: number;
  value: number;
}

/** Excluded spend read in parts (a month each), as one: totals summed by reason, then by item. */
export function mergeExcluded(parts: ExcludedSpend[]): ExcludedSpend {
  const reasons = new Map<string, Map<string, number>>();
  for (const p of parts)
    for (const r of p.reasons) {
      const items = reasons.get(r.reason) ?? new Map<string, number>();
      for (const i of r.items) items.set(i.name, (items.get(i.name) ?? 0) + i.total);
      reasons.set(r.reason, items);
    }
  const out = [...reasons].map(([reason, items]) => ({ reason, total: [...items.values()].reduce((t, v) => t + v, 0), items: [...items].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total) }));
  out.sort((a, b) => b.total - a.total);
  return { total: parts.reduce((t, p) => t + p.total, 0), reasons: out };
}

/** "1–12" for the days of a month so far. */

const dayRangeShort = (from: string, to: string) => (from === to ? `${Number(from.slice(8))}` : `${Number(from.slice(8))}–${Number(to.slice(8))}`);

/** The overview's strip: the worst open spend alerts, per service. Payments and cards are on the payment health page. */
function banners(c: Ctx): Banner[] {
  const spend = c.alerts.filter((a) => isLive(a) && isSpend(a)).sort(worstFirst);
  const shown = spend.slice(0, 4);
  const out: Banner[] = shown.map((a, i) => ({
    level: a.level,
    title: typeof a.evidence.text === "string" && a.evidence.text ? a.evidence.text : `${a.scopeLabel}: ${checkName(a.check)}`,
    detail: [a.scopeLabel, checkName(a.check), a.state === "acknowledged" ? `acknowledged${a.actionBy ? ` by ${a.actionBy}` : ""}` : `open since ${fmtDay(a.openedOn)}`, personName(c.config, a.owner) ? `owner: ${personName(c.config, a.owner)}` : ""].filter(Boolean).join(" · "),
    more: i === shown.length - 1 ? { href: "/alerts", text: `all ${spend.length} open spend alerts` } : null,
  }));
  if (!out.length) out.push({ level: Level.OK, title: "Nothing open", detail: "No open spend alerts on any service.", more: null });
  return out;
}

// ---- service drill-down ----

export interface RootLine {
  id: number;
  name: string;
  /** Its contributor kind (a card's name is admin only in an export: dashboard/export.ts). */
  kind: string;
  /** Spend over the days shown. */
  mtd: number;
  /** The earlier window (same days of last month, or the whole month before), for the change. */
  prevSame: number;
  lastMonth: number;
  /** Span over one month: its total in each earlier month of the range, newest first. */
  months: number[];
  share: number;
  /** Per day over the period (the page's days). */
  trend: number[];
  /** The last billing day it spent, in the window. */
  lastSeen: string | null;
  children: { name: string; mtd: number; share: number }[];
}

export interface ChildLine {
  name: string;
  mtd: number;
  prevSame: number;
  lastMonth: number;
  monthBefore: number;
  /** Span over one month: its total in each earlier month of the range, newest first. */
  months: number[];
  firstSeen: string | null;
}

export interface ServiceV2 extends ServicePeriod {
  cal: Calendar;
  /** How the page is cut, and the days it covers. */
  view: View;
  covers: Period;
  monthList: string[];
  service: ServiceRow;
  ownerName: string | null;
  categoryName: string;
  source: SourceFreshness | null;
  /** The days shown against the earlier window. */
  period: Compared;
  lastMonth: number;
  monthBefore: number;
  /** The source's first day when a window before it is compared (last month against the month before). */
  lastMonthGap: string | null;
  compare: "list price" | "net";
  usual: { value: number; frozen: boolean; since: string | null } | null;
  afterFirst: { from: string; total: number } | null;
  /** A past month: its biggest day. */
  peak: { day: string; value: number } | null;
  daily: { day: string; net: number; list: number; flagged: boolean }[];
  flaggedDays: number;
  closeup: { days: { day: string; value: number; flagged: boolean }[]; base: number; threshold: number; first: { day: string; value: number } } | null;
  spike: { factor: number; floor: number };
  rootKind: string | null;
  /** Every root line item, biggest over the days shown first. */
  roots: RootLine[];
  childKind: string | null;
  /** The next level down, by name across every root. */
  children: ChildLine[];
  repoCount: number;
  slack: { alert: AlertRow; channel: string | null; owner: string | null } | null;
  otherSources: string[];
  /** Another source's breakdown of a card-paid service (its vendor read directly): shown, never counted. */
  splits: SourceSplit[];
}

/**
 * A card-paid service whose vendor is also read directly (Vercel, Neon): the card charges are the spend, and the
 * vendor's own breakdown (by project, by product) is shown beside them as line items that are not counted.
 */
export interface SourceSplit {
  /** Connector id, and its display name. */
  source: string;
  name: string;
  rootKind: string | null;
  childKind: string | null;
  /** The source's total over the days shown, and over last month. */
  total: number;
  lastMonth: number;
  roots: RootLine[];
}

/** The splits of a service: every other source it has facts from, when its own spend source is a card connector. */
function sourceSplits(c: Ctx, svc: ServiceRow, others: string[], from: string, trendDays: number): SourceSplit[] {
  const primary = c.config.connectors.find((k) => k.id === svc.primaryConnector);
  if (primary?.connector.describe.costType !== "card") return [];
  const { cal } = c;
  return others.flatMap((source): SourceSplit[] => {
    const conn = c.config.connectors.find((k) => k.id === source);
    if (!conn || conn.connector.describe.costType === "card") return [];
    const r = rollupContributors(c.read.services, c.read.contributors, c.read.facts, from, cal.end, (s) => s === svc.id, PAYMENT_KINDS, (f) => f.connector === source);
    const total = [...r.net.entries()].filter(([id]) => r.byId.get(id)?.parent == null).reduce((t, [, v]) => t + sumIdx(r.days, v, cal.m0, cal.end), 0);
    const roots = rootLines(r, svc.id, cal, total, trendDays);
    if (!roots.lines.length) return [];
    const second = [...r.net.keys()].map((n) => r.byId.get(n)).filter((n): n is ContributorRow => n != null && n.parent != null && r.byId.get(n.parent)?.parent == null);
    return [{ source, name: conn.connector.describe.name, rootKind: roots.kind, childKind: mainKind(second), total, lastMonth: roots.lines.reduce((t, l) => t + l.lastMonth, 0), roots: roots.lines }];
  });
}

/** What one service's pages (the drill-down and Contributors) show of the period besides the month. */
export interface ServicePeriod {
  /** Span over one month: the range's total, and the source's first day when the range starts before it. */
  range: { from: string; to: string; total: number; gap: string | null } | null;
  /** Span over one month: the earlier months of the range, newest first, and each one's gap (the tables' extra columns). */
  monthCols: { month: string; gap: string | null }[];
  /** The chart at another grain or on the cash basis (null: the daily accrued chart, with the spike check's marks). */
  chart: SpendChart | null;
}

function servicePeriod(c: Ctx, svc: ServiceRow, at: At): ServicePeriod {
  const { period, view } = c;
  const sources = c.sourcesOf(svc);
  return {
    range: period.span > 1 ? { from: period.from, to: period.to, total: sumAt(at, period.from, period.to), gap: gapSince(c, sources, period.from) } : null,
    monthCols: period.months.slice(1).map((x) => ({ month: x, gap: gapSince(c, sources, x) })),
    // The daily accrued chart carries the spike marks; any other grain or basis is a plain chart of this service alone.
    chart: view.grain === "day" && view.basis === "accrued" ? null : spendChart(c, [svc]),
  };
}

/** The service's net per day over the period (from its first day of data), and whether the spike check flagged it. */
function dailyOver(c: Ctx, series: DailySeries, spikes: Spikes): { day: string; net: number; list: number; flagged: boolean }[] {
  const from = series.start ? maxDay(series.start, c.period.from) : c.cal.end;
  if (!series.days.length || from > c.cal.end) return [];
  const atN = atOf(series);
  const atL = atOf(series, "list");
  return denseDays(from, c.cal.end).map((day) => ({ day, net: atN.get(day) ?? 0, list: atL.get(day) ?? 0, flagged: spikes.flagged.has(day) }));
}

/** The biggest service over the days shown (where the nav's Service and Contributors links land). */
export function biggestService(c: Ctx): string | null {
  const top = c.read.services.map((s) => ({ id: s.id, m: periodOf(c, s.id) })).sort((a, b) => b.m - a.m || a.id.localeCompare(b.id))[0];
  return top && c.set.all.has(`service:${top.id}`) ? top.id : null;
}

/** Roots of a service in a rollup (ending on the last day shown), with their spend in the given months (`earlier`: the span's extra months). */
function rootLines(r: Rollup, svc: string, cal: Calendar, total: number, trendDays: number, earlier: string[] = []): { kind: string | null; lines: RootLine[] } {
  const roots = [...r.net.keys()].map((id) => r.byId.get(id)).filter((n): n is ContributorRow => n != null && n.service === svc && n.parent == null);
  const kids = new Map<number, ContributorRow[]>();
  for (const id of r.net.keys()) {
    const n = r.byId.get(id);
    if (n?.parent != null && n.service === svc) kids.set(n.parent, [...(kids.get(n.parent) ?? []), n]);
  }
  const m = (id: number, from: string, to: string) => sumIdx(r.days, r.net.get(id) ?? [], from, to);
  const lines = roots
    .map((n): RootLine => {
      const mtd = m(n.id, cal.m0, cal.end);
      const children = (kids.get(n.id) ?? []).map((k) => ({ name: k.name, mtd: m(k.id, cal.m0, cal.end), share: 0 })).sort((a, b) => b.mtd - a.mtd);
      for (const ch of children) ch.share = total > 0 ? ch.mtd / total : 0;
      const v = r.net.get(n.id) ?? [];
      const last = v.findLastIndex((x) => x !== 0);
      return { id: n.id, name: n.name, kind: n.kind, mtd, prevSame: m(n.id, cal.m1, cal.prevEnd), lastMonth: m(n.id, cal.m1, monthLast(cal.m1)), months: earlier.map((x) => m(n.id, x, monthLast(x))), share: total > 0 ? mtd / total : 0, trend: v.slice(-trendDays), lastSeen: last < 0 ? null : r.days[last], children };
    })
    .filter((l) => l.mtd !== 0 || l.lastMonth !== 0 || l.months.some((x) => x !== 0))
    .sort((a, b) => b.mtd - a.mtd || b.lastMonth - a.lastMonth || a.name.localeCompare(b.name));
  return { kind: mainKind(roots), lines };
}

/** null when the service does not exist. */
export function serviceV2(c: Ctx, id: string): ServiceV2 | null {
  const svc = c.read.services.find((s) => s.id === id);
  if (!svc) return null;
  const { cal, today, config, period, view } = c;
  const { end } = cal;
  const x = c.set.all.get(`service:${id}`);
  const series = x?.series ?? EMPTY;
  const atN = atOf(series);
  const k = config.checks.spike;
  const spikes = spikesOf(c, x, k.floor_service);
  const compare = k.compare === "net" ? "net" : "list price";
  const atC = compare === "net" ? atN : atOf(series, "list");
  const mtd = sumAt(atN, cal.m0, end);
  // The tiles' totals: under cash, the service's card charges or invoices (cashByService), as the chart shows them;
  // the line items below stay accrued (they are usage).
  const atT = view.basis === "cash" ? (c.cash.get(id) ?? new Map<string, number>()) : atN;
  const lastMonth = sumAt(atT, cal.m1, monthLast(cal.m1));
  const sources = c.sourcesOf(svc);

  // The daily chart covers the period only: the month shown, or the span's months ending with it.
  const daily = dailyOver(c, series, spikes);

  // The spike episode and its frozen usual day are the current state: the current month shows them. A past month
  // shows its own usual day (the median of the days before its last) and its biggest day.
  const cur = cal.partial ? spikes.current : null;
  let usual: ServiceV2["usual"] = null;
  if (cur?.baseline != null) usual = { value: cur.baseline, frozen: true, since: cur.openedOn };
  else if (series.days.length) {
    const prior = series.days.filter((d) => d < (cal.partial ? today : addDays(end, 1))).slice(-k.baseline_days);
    if (prior.length) usual = { value: median(prior.map((d) => atC.get(d) ?? 0)), frozen: false, since: null };
  }
  let closeup: ServiceV2["closeup"] = null;
  if (cur?.baseline != null && cur.days[0]) {
    const from = maxDay(maxDay(series.start, addDays(cur.openedOn, -24)), period.from);
    const to = minDay(today, addDays(cur.openedOn, 11));
    closeup = {
      days: denseDays(from, to).map((day) => ({ day, value: atC.get(day) ?? 0, flagged: spikes.flagged.has(day) })),
      base: cur.baseline,
      threshold: Math.max(k.factor * cur.baseline, cur.baseline + k.floor_service),
      first: { day: cur.days[0].day, value: cur.days[0].value },
    };
  }
  const inMonth = daily.filter((d) => d.day >= cal.m0);
  const peakDay = cal.partial ? null : inMonth.reduce<{ day: string; value: number } | null>((p, d) => (!p || d.net > p.value ? { day: d.day, value: d.net } : p), null);

  const r = rollupContributors(c.read.services, c.read.contributors, c.read.facts, minDay(cal.m2, period.from), end, (s) => s === id, PAYMENT_KINDS);
  const earlier = period.months.slice(1);
  const roots = rootLines(r, id, cal, mtd, denseDays(period.from, end).length, earlier);
  const second = [...r.net.keys()].map((n) => r.byId.get(n)).filter((n): n is ContributorRow => n != null && n.parent != null && r.byId.get(n.parent)?.parent == null);
  const childKind = mainKind(second);
  const byName = new Map<string, ChildLine>();
  for (const n of second.filter((s) => s.kind === childKind)) {
    const v = r.net.get(n.id) ?? [];
    const e = byName.get(n.name) ?? { name: n.name, mtd: 0, prevSame: 0, lastMonth: 0, monthBefore: 0, months: earlier.map(() => 0), firstSeen: null };
    earlier.forEach((x, i) => (e.months[i] += sumIdx(r.days, v, x, monthLast(x))));
    e.mtd += sumIdx(r.days, v, cal.m0, end);
    e.prevSame += sumIdx(r.days, v, cal.m1, cal.prevEnd);
    e.lastMonth += sumIdx(r.days, v, cal.m1, monthLast(cal.m1));
    e.monthBefore += sumIdx(r.days, v, cal.m2, monthLast(cal.m2));
    if (n.firstSeen && (!e.firstSeen || n.firstSeen < e.firstSeen)) e.firstSeen = n.firstSeen;
    byName.set(n.name, e);
  }
  const slackAlert = c.alerts.filter((a) => ofService(c, a, id) && isSpend(a)).sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.lastFlaggedOn.localeCompare(a.lastFlaggedOn))[0] ?? null;

  return {
    cal,
    view,
    covers: period,
    monthList: c.months,
    service: svc,
    ownerName: personName(config, svc.owner),
    categoryName: config.categories.find((k2) => k2.id === svc.category)?.name ?? svc.category,
    source: c.fresh.find((f) => f.id === svc.primaryConnector) ?? null,
    period: { now: sumAt(atT, cal.m0, end), before: sumAt(atT, cal.m1, cal.prevEnd), gap: gapSince(c, sources, cal.m1) },
    lastMonth,
    monthBefore: sumAt(atT, cal.m2, monthLast(cal.m2)),
    lastMonthGap: gapSince(c, sources, cal.m2),
    ...servicePeriod(c, svc, atT),
    compare,
    usual,
    afterFirst: cur ? { from: cur.openedOn, total: sumAt(atN, cur.openedOn, today) } : null,
    peak: peakDay,
    daily,
    flaggedDays: daily.filter((d) => d.flagged).length,
    closeup,
    spike: { factor: k.factor, floor: k.floor_service },
    rootKind: roots.kind,
    roots: roots.lines,
    childKind,
    children: [...byName.values()].filter((e) => e.mtd || e.lastMonth || e.monthBefore || e.months.some((x) => x !== 0)).sort((a, b) => b.mtd - a.mtd || b.lastMonth - a.lastMonth),
    repoCount: roots.lines.filter((l) => l.mtd > 0).length,
    slack: slackAlert ? { alert: slackAlert, channel: routeFor(config, { level: slackAlert.level, check: slackAlert.check, service: id, category: svc.category }).channels[0] ?? null, owner: personName(config, slackAlert.owner ?? svc.owner) } : null,
    // Excluded spend is shown once, as the overview's Excluded row: never named on a service.
    otherSources: r.otherSources.filter((x) => !isExcludedSource(x)),
    splits: sourceSplits(c, svc, r.otherSources.filter((x) => !isExcludedSource(x)), minDay(cal.m1, period.from), denseDays(period.from, end).length),
  };
}

// ---- contributors ----

export interface ContributorRowV2 {
  name: string;
  detail: string;
  child: boolean;
  owner: string | null;
  mtd: number;
  budget: { monthly: number; used: number } | null;
  status: { mark: LevelValue | null; text: string };
  /** Per day over the period (root line items only). */
  trend: number[] | null;
  prevSame: number;
  /** Span over one month: its total in each earlier month of the range, newest first. */
  months: number[];
  lastSeen: string | null;
}

/** A root line item and the line items under it. */
export interface LineItem {
  row: ContributorRowV2;
  children: ContributorRowV2[];
}

export interface ContributorsV2 extends ServicePeriod {
  cal: Calendar;
  /** How the page is cut, and the days it covers. */
  view: View;
  covers: Period;
  monthList: string[];
  service: ServiceRow;
  categoryName: string;
  /** Every service with more than one line item, biggest over the days shown first. */
  tabs: { id: string; name: string; mtd: number }[];
  sources: SourceFreshness[];
  mtd: number;
  prevSame: number;
  /** The source's first day when the earlier window starts before it (every change is "n/a"), else null. */
  gap: string | null;
  rootKind: string | null;
  childKind: string | null;
  rootCount: number;
  childCount: number;
  rootsMtd: number;
  seats: { mtd: number; count: number } | null;
  /** The single biggest line item over the days shown. */
  biggest: { name: string; mtd: number; share: number } | null;
  split: { name: string; mtd: number }[];
  /** Every root line item with its children, biggest over the days shown first. */
  items: LineItem[];
  /** A budget applies to at least one line item: only then is the budget column shown. */
  showBudget: boolean;
  /** Per day over the period (the daily accrued chart). */
  daily: { day: string; net: number; flagged: boolean }[];
  owner: string | null;
}

export function contributorsV2(c: Ctx, id: string): ContributorsV2 | null {
  const svc = c.read.services.find((s) => s.id === id);
  if (!svc) return null;
  const { cal, config, period } = c;
  const { end } = cal;
  const x = c.set.all.get(`service:${id}`);
  const series = x?.series ?? EMPTY;
  const at = atOf(series);
  const mtd = sumAt(at, cal.m0, end);
  // The period and last month (the change compares the month with it), per day.
  const r = rollupContributors(c.read.services, c.read.contributors, c.read.facts, minDay(cal.m1, period.from), end, undefined, PAYMENT_KINDS);
  const earlier = period.months.slice(1);
  const nodes = [...r.net.keys()].map((n) => r.byId.get(n)).filter((n): n is ContributorRow => n != null);
  const mine = nodes.filter((n) => n.service === id);

  // Tabs: every service with more than one contributor, biggest over the days shown first.
  const perService = new Map<string, number>();
  for (const n of nodes) perService.set(n.service, (perService.get(n.service) ?? 0) + 1);
  const tabs = c.read.services
    .filter((s) => (perService.get(s.id) ?? 0) > 1 || s.id === id)
    .map((s) => ({ id: s.id, name: s.name, mtd: periodOf(c, s.id) }))
    .sort((a, b) => b.mtd - a.mtd || a.name.localeCompare(b.name));

  const roots = rootLines(r, id, cal, mtd, denseDays(period.from, end).length, earlier);
  const rootNodes = mine.filter((n) => n.parent == null);
  const childNodes = mine.filter((n) => n.parent != null && r.byId.get(n.parent)?.parent == null);
  const m = (nid: number) => sumIdx(r.days, r.net.get(nid) ?? [], cal.m0, end);
  const seats = mine.filter((n) => n.kind === "seat");
  const category = svc.category;

  const budgetOf = (n: ContributorRow) => {
    const pseudo: ScopedSeries = {
      scope: { key: contributorKey(id, n.kind, n.id), label: n.name, level: "contributor", service: id, category, owner: null, kind: n.kind },
      series: EMPTY,
      connector: svc.primaryConnector,
      name: n.name,
      firstSeen: n.firstSeen,
    };
    const b = budgetFor(config, pseudo);
    return b && b.monthly > 0 ? { monthly: b.monthly, used: m(n.id) / b.monthly } : null;
  };
  const warnAt = config.checks.budget.warn_at;
  const statusOf = (budget: { used: number } | null, owner: string | null, firstSeen: string | null): ContributorRowV2["status"] => {
    if (budget) {
      const p = Math.round(budget.used * 100);
      if (budget.used >= 1) return { mark: Level.CRITICAL, text: `${p}% · over budget` };
      return { mark: budget.used >= warnAt ? Level.WARN : Level.OK, text: `${p}%${owner ? "" : " · no owner"}` };
    }
    if (!owner) return { mark: Level.WARN, text: firstSeen && firstSeen >= cal.m0 ? `New, no owner, no limit` : "No owner" };
    return { mark: null, text: "" };
  };
  const kids = new Map<number, ContributorRow[]>();
  for (const n of childNodes) kids.set(n.parent ?? 0, [...(kids.get(n.parent ?? 0) ?? []), n]);
  const nodeById = new Map(rootNodes.map((n) => [n.id, n]));
  const connector = svc.primaryConnector ?? "";
  const ownerOf = (n: ContributorRow) => personName(config, contributorOwner(config, connector, id, n));

  const p = (nid: number) => sumIdx(r.days, r.net.get(nid) ?? [], cal.m1, cal.prevEnd);
  const monthsOf = (nid: number) => earlier.map((mo) => sumIdx(r.days, r.net.get(nid) ?? [], mo, monthLast(mo)));
  const lastSeen = (nid: number) => {
    const v = r.net.get(nid) ?? [];
    const i = v.findLastIndex((x) => x !== 0);
    return i < 0 ? null : r.days[i];
  };
  const items: LineItem[] = [];
  for (const l of roots.lines) {
    const n = nodeById.get(l.id);
    if (!n) continue;
    const ch = (kids.get(n.id) ?? []).sort((a, b) => m(b.id) - m(a.id));
    const owner = ownerOf(n);
    const budget = budgetOf(n);
    const childKinds = mainKind(ch);
    items.push({
      row: {
        name: n.name,
        detail: [kindOne(n.kind), ch.length && childKinds ? `${ch.length} ${kindMany(childKinds, ch.length)}` : "", n.firstSeen && n.firstSeen >= cal.m0 ? `first seen ${fmtDay(n.firstSeen)}` : ""].filter(Boolean).join(" · "),
        child: false,
        owner,
        mtd: l.mtd,
        budget,
        status: statusOf(budget, owner, n.firstSeen),
        trend: l.trend,
        prevSame: l.prevSame,
        months: l.months,
        lastSeen: l.lastSeen,
      },
      children: ch.map((k) => {
        const kb = budgetOf(k);
        const ko = ownerOf(k);
        return { name: k.name, detail: kindOne(k.kind), child: true, owner: ko, mtd: m(k.id), budget: kb, status: kb ? statusOf(kb, ko, k.firstSeen) : { mark: null, text: "" }, trend: null, prevSame: p(k.id), months: monthsOf(k.id), lastSeen: lastSeen(k.id) };
      }),
    });
  }

  const spikes = spikesOf(c, x, config.checks.spike.floor_service);
  const split = roots.lines.slice(0, 5).map((l) => ({ name: l.name, mtd: l.mtd }));
  const restMtd = roots.lines.slice(5).reduce((t, l) => t + l.mtd, 0);
  if (restMtd > 0) split.push({ name: `${roots.lines.length - 5} smaller ${kindMany(roots.kind ?? "other", roots.lines.length - 5)}`, mtd: restMtd });

  return {
    cal,
    view: c.view,
    covers: period,
    monthList: c.months,
    service: svc,
    categoryName: config.categories.find((k) => k.id === svc.category)?.name ?? svc.category,
    ...servicePeriod(c, svc, at),
    tabs,
    sources: c.fresh.filter((f) => f.id === svc.primaryConnector),
    mtd,
    prevSame: sumAt(at, cal.m1, cal.prevEnd),
    gap: gapSince(c, c.sourcesOf(svc), cal.m1),
    rootKind: roots.kind,
    childKind: mainKind(childNodes),
    rootCount: rootNodes.length,
    childCount: childNodes.length,
    rootsMtd: roots.lines.reduce((t, l) => t + l.mtd, 0),
    seats: seats.length ? { mtd: seats.reduce((t, n) => t + m(n.id), 0), count: seats.length } : null,
    biggest: roots.lines[0] ? { name: roots.lines[0].name, mtd: roots.lines[0].mtd, share: roots.lines[0].share } : null,
    split: split.filter((s) => s.mtd > 0),
    items,
    showBudget: items.some((i) => i.row.budget != null || i.children.some((k) => k.budget != null)),
    daily: dailyOver(c, series, spikes),
    owner: personName(config, svc.owner),
  };
}

// ---- alerts and payment health ----

export type AlertTab = "open" | "acknowledged" | "closed";

export interface BudgetLine {
  label: string;
  mtd: number;
  monthly: number;
  used: number;
  level: LevelValue;
}

/**
 * An open "paying an account we can't see" alert as the alerts page shows it. The card and its holder are admin only:
 * for anyone else they are left out here, so the page never has them.
 */
export interface UnseenLine {
  level: LevelValue;
  vendor: string;
  /** "••4242 (Ops tools)" for an admin, null for anyone else. */
  card: string | null;
  /** The alert's title (unseenTitle): nothing admin only in it. */
  title: string;
  text: string;
  openedOn: string;
  row: Pick<AlertRow, "state" | "openedOn" | "actionBy" | "actionOn" | "closedOn" | "closeReason">;
}

export interface AlertsV2 {
  cal: Calendar;
  tab: AlertTab;
  counts: Record<AlertTab, number>;
  rows: AlertRow[];
  /** Open and acknowledged "paying an account we can't see" alerts, under their own heading. */
  unseen: UnseenLine[];
  owners: Map<string, string>;
  tiles: { open: number; byLevel: { level: LevelValue; n: number }[]; failing: number; outstanding: number; unknownAmounts: number; cardsNear: number; cardsAll: number; sourcesOk: number; sourcesAll: number; stale: number; never: number };
  budgets: BudgetLine[];
  sources: SourceFreshness[];
  payments: PaymentProblem[];
  paymentOwner: Map<string, string>;
  cards: CardLine[];
  route: string | null;
  criticalTo: string[];
  warnAt: number;
  /** The viewer is an admin: only then are the cards and holders above shown, and the page tags their columns [admin]. */
  admin: boolean;
}

/** The alerts page. `admin`: the viewer is an admin (the server-side session): only then does it carry cards and holders. */
export function alertsV2(c: Ctx, tab: AlertTab, admin = false): AlertsV2 {
  const { config, set, today } = c;
  const spend = c.alerts.filter(isSpend);
  const unseen = c.alerts
    .filter((a) => a.check === UNSEEN_CHECK && isLive(a))
    .sort(worstFirst)
    .map((a): UnseenLine => ({
      level: a.level,
      vendor: typeof a.evidence.vendor === "string" ? a.evidence.vendor : a.scopeLabel.split(" · ")[0],
      card: admin && typeof a.evidence.vendor === "string" ? unseenCardLabel({ card: typeof a.evidence.card === "string" ? a.evidence.card : null, cardLast4: typeof a.evidence.cardLast4 === "string" ? a.evidence.cardLast4 : null }) : null,
      // From the evidence, never the scope label (it names the card).
      title: unseenTitle({ vendor: typeof a.evidence.vendor === "string" ? a.evidence.vendor : a.scopeLabel.split(" · ")[0], paidFor: a.evidence.paidFor === "bills" ? "bills" : "credits" }),
      text: unseenAlertText(a.evidence, !admin),
      openedOn: a.openedOn,
      row: { state: a.state, openedOn: a.openedOn, actionBy: a.actionBy, actionOn: a.actionOn, closedOn: a.closedOn, closeReason: a.closeReason },
    }));
  const byTab: Record<AlertTab, AlertRow[]> = {
    open: spend.filter((a) => a.state === "open").sort(worstFirst),
    acknowledged: spend.filter((a) => a.state === "acknowledged").sort(worstFirst),
    closed: spend.filter((a) => a.state === "closed" || a.state === "re-baselined").sort((a, b) => (b.closedOn ?? "").localeCompare(a.closedOn ?? "")),
  };
  const live = [...byTab.open, ...byTab.acknowledged];
  const problems = paymentProblems(c.events, config.checks.payment, admin);
  const failing = problems.filter((p) => !p.settled && p.level === Level.CRITICAL);
  const cards = cardLines(c);
  const owners = new Map<string, string>();
  for (const a of spend) {
    const n = personName(config, a.owner);
    if (n) owners.set(a.alertKey, n);
  }
  const svcByName = new Map(c.read.services.map((s) => [s.name.toLowerCase(), s]));
  const paymentOwner = new Map<string, string>();
  for (const p of problems) {
    const n = personName(config, svcByName.get(p.event.vendor.toLowerCase())?.owner ?? null);
    if (n) paymentOwner.set(`${p.event.connector}:${p.event.externalId}`, n);
  }

  const svcName = new Map(c.read.services.map((s) => [s.id, s.name]));
  const warnAt = config.checks.budget.warn_at;
  const budgets: BudgetLine[] = [];
  for (const x of set.all.values()) {
    const b = budgetFor(config, x);
    if (!b || b.monthly <= 0) continue;
    const mtd = monthToDate(x.series, today);
    const used = mtd / b.monthly;
    const label = x.scope.level === "contributor" ? `${svcName.get(x.scope.service ?? "") ?? x.scope.service} · ${x.name ?? x.scope.label}` : x.scope.label;
    budgets.push({ label, mtd, monthly: b.monthly, used, level: used >= 1 ? Level.CRITICAL : used >= warnAt ? Level.WARN : Level.OK });
  }
  budgets.sort((a, b) => b.used - a.used || a.label.localeCompare(b.label));

  const levels = [Level.CRITICAL, Level.URGENT, Level.WARN] as const;
  return {
    cal: c.cal,
    tab,
    counts: { open: byTab.open.length, acknowledged: byTab.acknowledged.length, closed: byTab.closed.length },
    rows: byTab[tab],
    unseen,
    owners,
    tiles: {
      open: live.length,
      byLevel: levels.map((level) => ({ level, n: live.filter((a) => a.level === level).length })),
      failing: failing.length,
      // Known amounts only: a failing payment of unknown amount is counted apart, never added as $0.
      outstanding: failing.reduce((t, p) => t + (p.amount ?? 0), 0),
      unknownAmounts: failing.filter((p) => p.amount == null).length,
      cardsNear: cards.filter((k) => k.used != null && k.used >= 0.9).length,
      cardsAll: cards.length,
      sourcesOk: c.fresh.filter((f) => f.ok).length,
      sourcesAll: c.fresh.length,
      stale: c.fresh.filter((f) => !f.ok && f.okAt).length,
      never: c.fresh.filter((f) => !f.okAt).length,
    },
    budgets,
    sources: c.fresh,
    payments: problems,
    paymentOwner,
    cards,
    route: config.alerts.default_route ?? null,
    criticalTo: config.alerts.mentions.critical.map((p) => personName(config, p) ?? p),
    warnAt,
    admin,
  };
}

export { cap };
