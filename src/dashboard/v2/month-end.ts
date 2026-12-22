import type { SpendConfig } from "../../config/index.ts";
import { CASH_BASES } from "../../connectors/types.ts";
import type { FactRow, ServiceRow } from "../../db.ts";
import { excludedSource, isExcludedSource } from "../../spend/exclusions.ts";
import { countsTowardTotal } from "../../spend/series.ts";
import { billWindow, DEFAULT_DUE_DAYS } from "../../spend/unseen.ts";
import { addMonths, fmtDay, monthEnd, monthStart } from "../../time.ts";
import type { Ctx } from "./model.ts";

/**
 * Month-end for finance: the unbilled accruals of a closed month, and the bridge from highwater's number for a service to
 * a figure from the books (a QBO total). Pure: no I/O. Every day is a local calendar date (context() moved them).
 *
 * Which charge pays which usage month is one rule, the monthly-in-arrears billing period of the "paying an account we
 * can't see" check (spend/unseen.ts billWindow: a month's bill is charged from the 1st of the next month to its due days
 * after): a card charge or invoice that pays a vendor read directly pays the OLDEST unpaid usage month whose bill window
 * holds its posted day (matchPayments, first in first out), so a late October bill paid Dec 2 pays October and leaves
 * November unbilled; a charge that could pay two unpaid months says so. A service counted from its own charges (a card-paid
 * service) is cash already: nothing to accrue.
 */

/** How a row's dollars are measured: the vendor's own dollars, a connector's estimate (ConnectorDescription.dollars), or card charges or invoices (cash). */
export type AccrualBasis = "provider" | "estimate" | "card" | "invoice";

/** One posted day's payments for a service: in a match (matchPayments), the dollars of it applied to one usage month. */
export interface Payment {
  day: string;
  amount: number;
  /** The whole charge, when only part of it went to this month (a charge split across months). */
  of?: number;
  /** Admin only: the Brex card transaction ids posted that day for the service (each has a receipt link). */
  ids?: string[];
}

/** One stored Brex card charge (card_charge), its day on the local calendar: what a receipt link points at. Admin only. */
export interface CardChargeRef {
  /** The Brex card transaction id (card_charge.external_id). */
  id: string;
  /** The Brex connector that stored it (its raw store and token). */
  connector: string;
  service: string;
  day: string;
  amount: number;
}

export interface AccrualRow {
  id: string;
  name: string;
  basis: AccrualBasis;
  /** Usage in the month (accrued, counted net): what the overview totals count. */
  usage: number;
  /** Charges and invoices that pay the month's usage, posted by the as-of day (after month-end too). */
  charged: number;
  charges: Payment[];
  /** usage - charged when positive (still to accrue), else 0. */
  accrue: number;
  /** charged - usage when positive (prepaid, overpaid or charged twice), else 0: never netted into `accrue`. */
  credit: number;
  /** The last day a charge for the month can post (the end of its bill window); null for a cash row. */
  postsUntil: string | null;
  /** Why the month's mapping is not exact, when it is not. */
  note: string | null;
  /** A charge for it could also have paid another month with unpaid usage (matchPayments): its note says which. */
  ambiguous: boolean;
  /** Admin only, a card-paid row: its Brex card charges posted in the month (each has a receipt link). */
  cardCharges?: CardChargeRef[];
  /** An admin marked the service "always accrue" (table always_accrue): it counts in the total whatever its amount. */
  always: boolean;
  /** Counted in the headline: nothing to accrue, at or over the threshold, or always accrue. */
  aboveThreshold: boolean;
  /**
   * An admin marked the service "prepaid credits" (table prepaid_credits): its card charges and invoices are credit
   * purchases, so `charged`, `accrue` and `credit` are 0 and this ledger says what was bought, used and is left. null: not marked.
   */
  prepaid?: PrepaidLedger | null;
}

/**
 * A prepaid-credit service's month (prepaidLedger): purchases, provider-reported usage, and the balance carried forward.
 * The balance is cumulative purchases minus cumulative used, from the first month highwater has read (`since`).
 */
export interface PrepaidLedger {
  /** Credit purchases posted in the month: its card charges or invoices. */
  bought: number;
  /** The vendor's own usage dollars in the month; null when the vendor reports none (a service counted from its charges). Never priced by highwater. */
  used: number | null;
  /** The balance carried into the month. */
  opening: number;
  /** Carried forward: opening + bought - used. When `used` is null it is the purchases only. */
  balance: number;
  /** The first month counted (the oldest month read): purchases before it are not in the balance. */
  since: string;
}

/**
 * The prepaid ledger of `month` from each month's purchases and used dollars (keyed by the month's first day). `used`
 * null: the vendor reports no usage, so the balance is purchases only, never an estimated burn. Months after `month`
 * are ignored. Pure.
 */
export function prepaidLedger(bought: ReadonlyMap<string, number>, used: ReadonlyMap<string, number> | null, month: string): PrepaidLedger {
  const months = [...new Set([...bought.keys(), ...(used?.keys() ?? [])])].filter((m) => m <= month).sort();
  let opening = 0;
  for (const m of months) if (m < month) opening += cents(bought.get(m) ?? 0) - cents(used?.get(m) ?? 0);
  const b = round2(bought.get(month) ?? 0);
  const u = used ? round2(used.get(month) ?? 0) : null;
  return { bought: b, used: u, opening: opening / 100, balance: (opening + cents(b) - cents(u ?? 0)) / 100, since: months[0] ?? month };
}

/**
 * CopilotKit's accrual materiality threshold, in dollars: an amount to accrue under it is listed apart (below the table)
 * and left out of the headline total, unless an admin marked its service "always accrue".
 */
export const ACCRUAL_THRESHOLD = 1000;

export interface MonthEnd {
  /** The month closed (its first day) and its last day. */
  month: string;
  end: string;
  /** The day "charged so far" runs to: today. */
  asOf: string;
  /** The materiality threshold applied (ACCRUAL_THRESHOLD). */
  threshold: number;
  /** The rows counted in the total, biggest amount to accrue first. */
  rows: AccrualRow[];
  /** The rows whose amount to accrue is above 0 and under the threshold (not always accrue): shown apart, not in the total. */
  below: AccrualRow[];
  /** Over `rows`. `accrue`: the positive amounts only (the headline); `credit`: the prepaid or overpaid amounts, apart. */
  totals: { usage: number; charged: number; accrue: number; credit: number };
  /** Over `below`: its subtotal. */
  belowTotals: { usage: number; charged: number; accrue: number };
  /** The closed months a person can pick, newest first. */
  closed: string[];
}

/** Under the threshold and not always accrue: listed apart. A row with nothing to accrue (0) stays in the table. */
export const belowThreshold = (r: { accrue: number; always: boolean }, threshold: number = ACCRUAL_THRESHOLD) => !r.always && r.accrue > 0 && r.accrue < threshold;

const cents = (n: number) => Math.round(n * 100);
export const round2 = (n: number) => cents(n) / 100;
const sum = (xs: number[]) => xs.reduce((t, x) => t + cents(x), 0) / 100;

/** The ordinal of a day of the month: "3rd", "22nd". */
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/** A charge posted after this day of the month is a mid-month charge: the vendor's billing period does not follow calendar months. */
const EARLY_MONTH_DAYS = 7;

/** How a service is measured and paid, for the month-end rules. */
export interface Paid {
  svc: ServiceRow;
  /** Counted from its own charges or invoices (a card connector, or no primary source): cash already. */
  cash: boolean;
  basis: AccrualBasis;
  dueDays: number;
  /** Payment-only charges and invoices (another source pays the vendor read directly), by posted day. */
  payments: Map<string, number>;
}

function paidOf(config: SpendConfig, svc: ServiceRow, facts: FactRow[]): Paid {
  const k = svc.primaryConnector ? config.connectors.find((x) => x.id === svc.primaryConnector) : undefined;
  const cash = !k || k.connector.describe.costType === "card";
  const p = k?.connector.describe.payments;
  const dueDays = p?.kind === "monthly" ? (p.dueDays ?? DEFAULT_DUE_DAYS) : DEFAULT_DUE_DAYS;
  // A vendor's payments: card charges, else invoices (never both, which would count one bill twice: model.ts cashByService).
  const by = new Map<string, Map<string, number>>();
  if (!cash) {
    for (const f of facts) {
      if (f.service !== svc.id || isExcludedSource(f.connector) || countsTowardTotal(f, svc) || !f.basis || !CASH_BASES.some((b) => b === f.basis)) continue;
      const at = by.get(f.basis) ?? new Map<string, number>();
      at.set(f.day, (at.get(f.day) ?? 0) + f.net);
      by.set(f.basis, at);
    }
  }
  const basis: AccrualBasis = cash ? (svc.costType === "invoice" ? "invoice" : "card") : k?.connector.describe.dollars === "estimate" ? "estimate" : "provider";
  return { svc, cash, basis, dueDays, payments: by.get("charge") ?? by.get("invoice") ?? new Map<string, number>() };
}

/** The last day a charge can pay `month`: the end of its bill window. */
const postsUntil = (month: string, dueDays: number) => billWindow(month, dueDays).to;

/** Counted usage of a service over [from, to]. A charge's uncovered part (seats, spend/uncovered.ts) is paid by that charge already: never accrued. */
const usageOf = (facts: FactRow[], svc: ServiceRow, from: string, to: string) => sum(facts.filter((f) => f.service === svc.id && f.day >= from && f.day <= to && !f.uncovered && countsTowardTotal(f, svc)).map((f) => f.net));

/** Which usage months each payment pays (matchPayments). */
export interface Matched {
  /** Per usage month: the dollars of each payment applied to it, oldest first (a split charge shows in each month it paid). */
  byMonth: Map<string, Payment[]>;
  /** Per usage month: the payments that could also have paid another month with a balance left, and the months they could pay. */
  ambiguous: Map<string, { day: string; amount: number; months: string[] }[]>;
}

/** The most months back a charge can pay: one posted in December pays September at the oldest (a bill paid very late). */
export const MAX_LATE_MONTHS = 3;

/**
 * How many months before the month asked a month-end or reconcile read starts: dollars settle the oldest balance first,
 * so a month's charges depend on the balances before it. A remainder older than this is taken as settled.
 */
export const MATCH_HISTORY_MONTHS = 12;

/** The months a charge posted on `day` can pay, oldest first: the MAX_LATE_MONTHS before its own month. */
export function payableMonths(day: string): string[] {
  const out: string[] = [];
  for (let i = MAX_LATE_MONTHS; i >= 1; i--) out.push(addMonths(monthStart(day), -i));
  return out;
}

/**
 * Which usage months each payment (posted by `asOf`) pays, by DOLLARS, oldest payment first. A charge settles the oldest
 * unpaid balance among the months it can pay (payableMonths), then the next, splitting itself across months where it
 * must: a month is paid only once its balance (its usage less what earlier charges applied) is zero. What is left after
 * every balance is settled goes to the latest month it can pay, as a prepayment or overpayment (a credit there); a
 * refund (a negative charge) goes there too. So the dollars applied across months always equal the charges.
 * An estimated month (basis "estimate") is settled by the first charge applied to it: highwater priced its usage, so a
 * bill under the estimate is variance, not a balance for the next charge to pay.
 * The payment windows (billWindow) only label a match: a
 * charge whose window holds two or more months with a balance left is ambiguous. Card charges carry no billing period of
 * their own to match on.
 */
export function matchPayments(p: Paid, facts: FactRow[], asOf: string): Matched {
  const left = new Map<string, number>(); // cents still unpaid, per usage month
  const balance = (m: string) => {
    if (!left.has(m)) left.set(m, Math.max(0, cents(usageOf(facts, p.svc, m, monthEnd(m)))));
    return left.get(m) ?? 0;
  };
  const byMonth = new Map<string, Payment[]>();
  const ambiguous = new Map<string, { day: string; amount: number; months: string[] }[]>();
  const apply = (m: string, pay: Payment) => byMonth.set(m, [...(byMonth.get(m) ?? []), pay]);
  const payments = [...p.payments].filter(([day]) => day <= asOf).sort((a, b) => a[0].localeCompare(b[0]));
  for (const [day, raw] of payments) {
    const whole = cents(raw);
    const months = payableMonths(day);
    const owed = months.filter((m) => balance(m) > 0);
    const inWindow = owed.filter((m) => {
      const w = billWindow(m, p.dueDays);
      return w.from <= day && day <= w.to;
    });
    if (inWindow.length > 1) for (const m of inWindow) ambiguous.set(m, [...(ambiguous.get(m) ?? []), { day, amount: whole / 100, months: inWindow }]);
    const parts: [string, number][] = [];
    let rest = whole;
    if (rest > 0) {
      for (const m of owed) {
        const take = Math.min(rest, balance(m));
        if (take <= 0) continue;
        // An estimate is not the bill: a charge that pays an estimated month settles it, and any shortfall is the
        // estimate's variance, not dollars still owed that would take the next bill. Vendor-reported dollars carry over.
        left.set(m, p.basis === "estimate" ? 0 : balance(m) - take);
        parts.push([m, take]);
        rest -= take;
        if (rest === 0) break;
      }
    }
    if (rest !== 0) parts.push([months[months.length - 1], rest]);
    for (const [m, c] of parts) {
      apply(m, {
        day,
        amount: c / 100,
        ...(parts.length > 1 ? { of: whole / 100 } : {}),
      });
    }
  }
  return { byMonth, ambiguous };
}

const monthWordLong = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(new Date(`${m}T00:00:00Z`));

/** The note on a month whose match is ambiguous: which charge, which months, and where it went. */
function ambiguousNote(m: Matched, month: string): string | null {
  const xs = m.ambiguous.get(month);
  if (!xs?.length) return null;
  return xs
    .map((x) => {
      const went = [...m.byMonth]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .flatMap(([mo, ps]) => ps.filter((q) => q.day === x.day).map((q) => `$${q.amount.toFixed(2)} to ${monthWordLong(mo)}`));
      return `Ambiguous match: the ${fmtDay(x.day)} charge ($${x.amount.toFixed(2)}) could pay ${x.months.map(monthWordLong).join(" or ")}. highwater applied it to the oldest unpaid balance first (${went.join(", ")}). Check the vendor's invoice.`;
    })
    .join(" ");
}

/** Why a service's month mapping is approximate: its payments post mid-month (a billing period across two calendar months). */
function mappingNote(p: Paid): string | null {
  const late = [...new Set([...p.payments.keys()].map((d) => Number(d.slice(8))).filter((n) => n > EARLY_MONTH_DAYS))].sort((a, b) => a - b);
  if (!late.length) return null;
  return `Charged mid-month (the ${late.map(ordinal).join(", ")}): its billing period does not follow calendar months, so a charge can pay part of two months and this split is approximate. Check the vendor's invoice for the period it covers.`;
}

/** The closed months with data, newest first: every month before the current one. */
export function closedMonths(c: Ctx): string[] {
  return c.months.filter((m) => m < monthStart(c.today));
}

/** The "?close=YYYY-MM" month, or the last closed month. */
export function closeMonthOf(c: Ctx, asked: string | null): string {
  const last = addMonths(monthStart(c.today), -1);
  const m = asked && /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? `${asked}-01` : last;
  return m > last ? last : m;
}

/** Dollars by month (its first day), from (day, dollars) pairs posted by `asOf`. */
function byMonthOf(xs: Iterable<[string, number]>, asOf: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [day, n] of xs) if (day <= asOf) out.set(monthStart(day), round2((out.get(monthStart(day)) ?? 0) + n));
  return out;
}

/**
 * A prepaid-credit service's row (marked by an admin): its charges or invoices are purchases ("bought"), never the
 * month's spend or an accrual. A vendor read directly reports its own usage dollars ("used", also the row's usage); a
 * service counted from its charges reports none, so its usage is 0 and its balance is purchases only. null: nothing
 * bought, used or left in the month.
 */
function prepaidRow(p: Paid, facts: FactRow[], month: string, asOf: string, always: boolean): AccrualRow | null {
  const svc = p.svc;
  const counted = facts.filter((f) => f.service === svc.id && !f.uncovered && countsTowardTotal(f, svc)).map((f): [string, number] => [f.day, f.net]);
  const bought = byMonthOf(p.cash ? counted : p.payments, asOf);
  // Only the vendor's own dollars draw the balance down: an estimate (priced by highwater) is never burn.
  const used = p.basis === "provider" ? byMonthOf(counted, asOf) : null;
  const ledger = prepaidLedger(bought, used, month);
  if (ledger.bought === 0 && !ledger.used && ledger.balance === 0) return null;
  const since = `${monthWordLong(ledger.since)} ${ledger.since.slice(0, 4)}`;
  const note = used
    ? `Prepaid credits: its provider-reported usage draws down credits bought with its card charges or invoices, which are not counted as spend or accrued. Balance since ${since}.`
    : `Prepaid credits: its ${p.cash ? "card charges" : "card charges or invoices"} are credit purchases, not the month's spend. The vendor reports no usage dollars, so used is unknown and the balance is purchases only (since ${since}).`;
  return {
    id: svc.id,
    name: svc.name,
    basis: p.basis,
    usage: ledger.used ?? 0,
    charged: 0,
    charges: [],
    accrue: 0,
    credit: 0,
    postsUntil: null,
    note,
    ambiguous: false,
    always,
    aboveThreshold: true,
    prepaid: ledger,
  };
}

/**
 * The unbilled accruals of `month` (its first day) as of today: per service, the month's usage, the charges that pay it
 * posted so far (matchPayments), and what is left to accrue. Rows with neither usage nor charges are left out. Sorted by
 * the amount to accrue, biggest first, so the big-ticket items are on top. A row with an amount under `threshold` goes to
 * `below`, out of the total, unless its service is in `always` (marked "always accrue" by an admin). A service in
 * `prepaidMarks` (marked "prepaid credits" by an admin) is a prepaid ledger instead (prepaidRow): nothing to accrue.
 *
 * `cardCharges` (admin only: null for anyone else, so their page carries no charge id): the stored Brex card charges,
 * days on the local calendar. Each payment then names the Brex transactions posted that day for its service, and a
 * card-paid row lists its Brex charges posted in the month: what the receipt links point at (receiptIds).
 */
export function monthEndAccruals(c: Ctx, month: string, cardCharges: readonly CardChargeRef[] | null = null, always: ReadonlySet<string> = new Set(), threshold: number = ACCRUAL_THRESHOLD, prepaidMarks: ReadonlySet<string> = new Set()): MonthEnd {
  const end = monthEnd(month);
  const facts = c.read.facts;
  const rows: AccrualRow[] = [];
  const bySvc = new Map<string, CardChargeRef[]>();
  for (const x of cardCharges ?? []) bySvc.set(x.service, [...(bySvc.get(x.service) ?? []), x]);
  for (const svc of c.read.services) {
    const p = paidOf(c.config, svc, facts);
    const usage = usageOf(facts, svc, month, end);
    const mine = bySvc.get(svc.id) ?? [];
    const marked = always.has(svc.id);
    const inMonth = mine.filter((x) => x.day >= month && x.day <= end);
    if (prepaidMarks.has(svc.id)) {
      // Its Brex charges in the month (the credits bought) keep their receipt links, for an admin.
      const row = prepaidRow(p, facts, month, c.today, marked);
      if (row) rows.push(cardCharges ? { ...row, cardCharges: inMonth } : row);
      continue;
    }
    if (p.cash) {
      if (usage !== 0) rows.push({ id: svc.id, name: svc.name, basis: p.basis, usage, charged: usage, charges: [], accrue: 0, credit: 0, postsUntil: null, note: null, ambiguous: false, ...(cardCharges ? { cardCharges: inMonth } : {}), always: marked, aboveThreshold: true, prepaid: null });
      continue;
    }
    const matched = matchPayments(p, facts, c.today);
    const charges = (matched.byMonth.get(month) ?? []).map((x) => (cardCharges ? { ...x, ids: mine.filter((y) => y.day === x.day).map((y) => y.id) } : x));
    const charged = sum(charges.map((x) => x.amount));
    if (usage === 0 && charged === 0) continue;
    const never = p.payments.size === 0;
    const ambiguous = ambiguousNote(matched, month);
    const left = round2(usage - charged);
    const credit = left < 0 ? -left : 0;
    const prepaid = credit > 0 ? `Prepaid or overpaid: charged $${credit.toFixed(2)} more than the month's usage (a prepayment, an overpayment or a double charge). Shown as a credit, not netted against the accruals.` : null;
    const notes = [never ? "highwater sees no card charge or invoice for this service, so the whole month is shown as unbilled. Check how it is paid." : mappingNote(p), ambiguous, prepaid].filter((n): n is string => n != null);
    const accrue = left > 0 ? left : 0;
    rows.push({
      id: svc.id,
      name: svc.name,
      basis: p.basis,
      usage,
      charged,
      charges,
      accrue,
      credit,
      postsUntil: postsUntil(month, p.dueDays),
      note: notes.length ? notes.join(" ") : null,
      ambiguous: ambiguous != null,
      always: marked,
      aboveThreshold: !belowThreshold({ accrue, always: marked }, threshold),
      prepaid: null,
    });
  }
  rows.sort((a, b) => b.accrue - a.accrue || b.credit - a.credit || b.usage - a.usage || a.name.localeCompare(b.name));
  const counted = rows.filter((r) => r.aboveThreshold);
  const below = rows.filter((r) => !r.aboveThreshold);
  return {
    month,
    end,
    asOf: c.today,
    threshold,
    rows: counted,
    below,
    totals: { usage: sum(counted.map((r) => r.usage)), charged: sum(counted.map((r) => r.charged)), accrue: sum(counted.map((r) => r.accrue)), credit: sum(counted.map((r) => r.credit)) },
    belowTotals: { usage: sum(below.map((r) => r.usage)), charged: sum(below.map((r) => r.charged)), accrue: sum(below.map((r) => r.accrue)) },
    closed: closedMonths(c),
  };
}

/** Every Brex transaction id a month-end page links a receipt for: the one list the receipt route accepts (no open proxy). */
export function receiptIds(me: MonthEnd): Set<string> {
  return new Set([...me.rows, ...me.below].flatMap((r) => [...r.charges.flatMap((x) => x.ids ?? []), ...(r.cardCharges ?? []).map((x) => x.id)]));
}

// ---- reconcile: highwater's number to a figure from the books ----

export type BridgeKey = "usage" | "not-yet-charged" | "no-charge" | "earlier-usage" | "billing-difference" | "estimate-variance" | "rounding" | "cash" | "yours" | "unexplained";

export interface BridgeLine {
  key: BridgeKey;
  label: string;
  amount: number;
  /** What it is made of, in words (months, days). */
  detail: string;
  /** A subtotal or the end of the bridge, not a step. */
  total?: boolean;
}

/** One usage month of the period: its usage and the charges that pay it posted in the period. */
export interface BridgeMonth {
  month: string;
  usage: number;
  paid: number;
  paidDays: string[];
  /** The days of the charges that pay it posted after the period (as of today). */
  paidAfter: string[];
  /** How the month enters the bridge. */
  kind: "billed" | "after" | "none" | "cash";
}

export interface Bridge {
  service: ServiceRow;
  basis: AccrualBasis;
  from: string;
  to: string;
  external: number;
  lines: BridgeLine[];
  months: BridgeMonth[];
  /** The figure entered is highwater's cash to the cent. */
  ties: boolean;
  /** Usage an exclusion rule kept out of this service over the period (a memo: in neither number). */
  excluded: number;
}

/** The longest period a reconcile covers, in months. */
export const MAX_RECONCILE_MONTHS = 36;

/** A reconcile asked for: its months and figure, or why they cannot be used. */
export type ReconcileAsk = { from: string; to: string; amount: number } | { error: string };

/**
 * A figure as people type it from the books: `1234.56`, `$1,234.56`, `-1,234.56`, `-$1,234.56`, or the accounting
 * negative `(1,234.56)`. Thousands separators only in threes; at most two decimals. null: not an amount.
 */
export function parseAmount(typed: string): number | null {
  const NUM = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?`;
  const t = typed.trim();
  const paren = new RegExp(String.raw`^\(\$?${NUM}\)$`).exec(t);
  const plain = new RegExp(String.raw`^(-)?\$?${NUM}$`).exec(t);
  if (paren) return -Number(`${paren[1].replace(/,/g, "")}${paren[2] ?? ""}`);
  if (plain) return (plain[1] ? -1 : 1) * Number(`${plain[2].replace(/,/g, "")}${plain[3] ?? ""}`);
  return null;
}

/**
 * The ?rec_from=YYYY-MM&rec_to=YYYY-MM&rec_amount= a service page carries. null: none asked for. An error: what is
 * wrong, to show by the form. The months are at most MAX_RECONCILE_MONTHS long; `withData` (the earliest month with
 * data, checked once the page has read) bounds the start.
 */
export function parseReconcile(q: URLSearchParams): ReconcileAsk | null {
  if (!q.has("rec_from") && !q.has("rec_to") && !q.has("rec_amount")) return null;
  const m = (v: string | null) => (v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? `${v}-01` : null);
  const from = m(q.get("rec_from"));
  const to = m(q.get("rec_to"));
  if (!from || !to) return { error: "Pick a from month and a to month." };
  if (from > to) return { error: "The from month is after the to month." };
  const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
  if (months > MAX_RECONCILE_MONTHS) return { error: `The period is ${months} months long: pick at most ${MAX_RECONCILE_MONTHS} months.` };
  const amount = parseAmount(q.get("rec_amount") ?? "");
  if (amount == null) return { error: `Not an amount: "${(q.get("rec_amount") ?? "").slice(0, 40)}". Type it like 1234.56, $1,234.56, -1,234.56 or (1,234.56).` };
  return { from, to: monthEnd(to), amount };
}

/** The ask, or an error when it starts before `earliest` (the first month with data, or null when there is none). */
export function boundReconcile(ask: ReconcileAsk, earliest: string | null): ReconcileAsk {
  if ("error" in ask) return ask;
  if (!earliest || ask.from < earliest) return { error: `highwater has no data before ${earliest ? monthWord(earliest) : "now"}: pick a from month on or after it.` };
  return ask;
}

const monthWord = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", year: "numeric" }).format(new Date(`${m}T00:00:00Z`));

/**
 * The bridge from highwater's usage for `id` over [from, to] (whole months) to `external`: usage, minus usage whose bill
 * posts after the period, plus charges in the period for usage before it, plus each billed month's difference between its
 * charges and its usage (the estimate's variance, or what the usage API does not report, such as seats), equals the
 * charges posted in the period (cash, what the books carry); the rest is unexplained. Every line from the same rule as
 * the accruals (matchPayments). A card-paid service's usage is its charges: the bridge is one step. null: no such service.
 */
export function reconcile(c: Ctx, id: string, from: string, to: string, external: number): Bridge | null {
  const svc = c.read.services.find((s) => s.id === id);
  if (!svc) return null;
  const facts = c.read.facts;
  const p = paidOf(c.config, svc, facts);
  const months: BridgeMonth[] = [];
  for (let m = monthStart(from); m <= to; m = addMonths(m, 1)) months.push({ month: m, usage: usageOf(facts, svc, m, monthEnd(m)), paid: 0, paidDays: [], paidAfter: [], kind: p.cash ? "cash" : "none" });
  const usage = sum(months.map((m) => m.usage));
  const excluded = svc.primaryConnector && !p.cash ? sum(facts.filter((f) => f.service === id && f.connector === excludedSource(svc.primaryConnector!) && f.day >= from && f.day <= to).map((f) => f.net)) : 0;
  const lines: BridgeLine[] = [{ key: "usage", label: "highwater usage (accrued)", amount: usage, detail: `${svc.name}, ${monthWord(from)} to ${monthWord(to)}, counted on the day it happened` }];
  let cash = usage;
  if (!p.cash) {
    const posted = [...p.payments].filter(([day]) => day >= from && day <= to && day <= c.today).sort((a, b) => a[0].localeCompare(b[0]));
    const earlier: [string, number][] = [];
    const matched = matchPayments(p, facts, c.today);
    // Each posted charge's dollars, as matched: to a month of the period, or to one before it (a charge pays the months
    // before the one it posts in, so never one after the period). Every dollar of a charge is applied somewhere.
    for (const [month, ps] of [...matched.byMonth].sort((a, b) => a[0].localeCompare(b[0]))) {
      for (const q of ps) {
        if (q.day < from || q.day > to) continue;
        const m = months.find((x) => x.month === month);
        if (m) {
          m.paid = round2(m.paid + q.amount);
          if (!m.paidDays.includes(q.day)) m.paidDays.push(q.day);
        } else earlier.push([q.day, q.amount]);
      }
    }
    earlier.sort((a, b) => a[0].localeCompare(b[0]));
    // A month with no charge in the period is timing when its charge posted after the period (matched, as of today) or
    // can still post after it (its payment window runs past the period's end); only otherwise is no charge found.
    for (const m of months) {
      m.paidAfter = (matched.byMonth.get(m.month) ?? []).filter((q) => q.day > to).map((q) => q.day);
      m.kind = m.paidDays.length ? "billed" : m.paidAfter.length || billWindow(m.month, p.dueDays).to > to ? "after" : "none";
    }
    const after = months.filter((m) => m.kind === "after" && m.usage !== 0);
    const none = months.filter((m) => m.kind === "none" && m.usage !== 0);
    const billed = months.filter((m) => m.kind === "billed");
    const list = (xs: string[]) => xs.join(", ");
    const charges = (xs: [string, number][]) => list(xs.map(([d, a]) => `${fmtDay(d)} ${a.toFixed(2)}`));
    const afterWord = (m: BridgeMonth) => `${monthWord(m.month)} ${m.paidAfter.length ? `paid ${m.paidAfter.map(fmtDay).join(", ")}` : "not charged yet"}`;
    if (after.length) lines.push({ key: "not-yet-charged", label: "Timing: usage billed after the period", amount: -sum(after.map((m) => m.usage)), detail: `${list(after.map(afterWord))}: charged, or still to be charged, after ${fmtDay(to)}` });
    if (earlier.length) lines.push({ key: "earlier-usage", label: "Timing: charges in the period for earlier usage", amount: sum(earlier.map((x) => x[1])), detail: `${charges(earlier)}: each settles usage from before the period (oldest unpaid balance first)` });
    if (billed.length) {
      const est = p.basis === "estimate";
      lines.push({
        key: est ? "estimate-variance" : "billing-difference",
        label: est ? "Estimate variance: billed minus estimated usage" : "Billed minus usage (what the usage API does not report, e.g. seats or plan fees)",
        amount: sum(billed.map((m) => m.paid - m.usage)),
        detail: list(billed.map((m) => `${monthWord(m.month)} ${(m.paid - m.usage).toFixed(2)}`)),
      });
    }
    if (none.length) lines.push({ key: "no-charge", label: "Usage with no charge found in its billing window", amount: -sum(none.map((m) => m.usage)), detail: `${list(none.map((m) => monthWord(m.month)))}: uncharged, declined, or paid some other way` });
    cash = sum(posted.map((x) => x[1]));
  }
  lines.push({ key: "cash", label: p.cash ? "highwater cash: the charges themselves" : "highwater cash: charges posted in the period", amount: cash, detail: p.cash ? `${svc.name} is counted from its ${p.basis === "invoice" ? "invoices" : "card charges"}: usage and cash are the same` : `Card charges or invoices that paid ${svc.name}, posted ${fmtDay(from)} to ${fmtDay(to)}`, total: true });
  // The steps add up to cash exactly (cents): a gap here would be a bug in the rule above, shown rather than hidden.
  const steps = sum(lines.filter((l) => !l.total).map((l) => l.amount));
  if (cents(steps) !== cents(cash)) lines.splice(lines.length - 1, 0, { key: "rounding", label: "Rounding", amount: round2(cash - steps), detail: "cents left after the steps" });
  const unexplained = round2(external - cash);
  lines.push({ key: "yours", label: "Your figure", amount: round2(external), detail: "as entered", total: true });
  lines.push({ key: "unexplained", label: unexplained === 0 ? "Unexplained: none, it ties" : "Unexplained", amount: unexplained, detail: unexplained === 0 ? "" : "your figure minus highwater cash: not accounted for by any line above", total: true });
  return { service: svc, basis: p.basis, from, to, external: round2(external), lines, months, ties: unexplained === 0, excluded };
}
