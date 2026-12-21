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
 * after): a card charge or invoice that pays a vendor read directly pays the latest usage month whose bill window holds
 * its posted day, so a charge posted in December pays November. A service counted from its own charges (a card-paid
 * service) is cash already: nothing to accrue.
 */

/** How a row's dollars are measured: the vendor's own dollars, a connector's estimate (ConnectorDescription.dollars), or card charges or invoices (cash). */
export type AccrualBasis = "provider" | "estimate" | "card" | "invoice";

/** One posted day's payments for a service. */
export interface Payment {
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
  /** usage - charged. */
  accrue: number;
  /** The last day a charge for the month can post (its bill window, up to the next month's end); null for a cash row. */
  postsUntil: string | null;
  /** Why the month's mapping is not exact, when it is not. */
  note: string | null;
}

export interface MonthEnd {
  /** The month closed (its first day) and its last day. */
  month: string;
  end: string;
  /** The day "charged so far" runs to: today. */
  asOf: string;
  /** Biggest amount to accrue first. */
  rows: AccrualRow[];
  totals: { usage: number; charged: number; accrue: number };
  /** The closed months a person can pick, newest first. */
  closed: string[];
}

const cents = (n: number) => Math.round(n * 100);
export const round2 = (n: number) => cents(n) / 100;
const sum = (xs: number[]) => xs.reduce((t, x) => t + cents(x), 0) / 100;

/** The ordinal of a day of the month: "3rd", "22nd". */
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/** A charge posted after this day of the month is a mid-month charge: the vendor's billing period does not follow calendar months. */
const EARLY_MONTH_DAYS = 7;

/** How a service is measured and paid, for the month-end rules. */
interface Paid {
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

/**
 * The usage month (its first day) a payment posted on `day` pays: the latest month whose bill window (billWindow) holds
 * the day. null when none does (a connector's due days shorter than the day of the month): no month's bill explains it.
 */
export function paysMonth(day: string, dueDays: number = DEFAULT_DUE_DAYS): string | null {
  for (let m = addMonths(monthStart(day), -1), i = 0; i < 24; m = addMonths(m, -1), i++) {
    const w = billWindow(m, dueDays);
    if (w.from <= day && day <= w.to) return m;
    if (w.to < day) return null;
  }
  return null;
}

/** The last day a charge can pay `month`: its bill window's end, at most the next month's last day (a later charge pays the next month). */
const postsUntil = (month: string, dueDays: number) => {
  const w = billWindow(month, dueDays);
  return w.to < monthEnd(w.from) ? w.to : monthEnd(w.from);
};

/** Counted usage of a service over [from, to]. */
const usageOf = (facts: FactRow[], svc: ServiceRow, from: string, to: string) => sum(facts.filter((f) => f.service === svc.id && f.day >= from && f.day <= to && countsTowardTotal(f, svc)).map((f) => f.net));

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

/**
 * The unbilled accruals of `month` (its first day) as of today: per service, the month's usage, the charges that pay it
 * posted so far (paysMonth), and what is left to accrue. Rows with neither usage nor charges are left out. Sorted by
 * the amount to accrue, biggest first, so the big-ticket items are on top.
 */
export function monthEndAccruals(c: Ctx, month: string): MonthEnd {
  const end = monthEnd(month);
  const facts = c.read.facts;
  const rows: AccrualRow[] = [];
  for (const svc of c.read.services) {
    const p = paidOf(c.config, svc, facts);
    const usage = usageOf(facts, svc, month, end);
    if (p.cash) {
      if (usage !== 0) rows.push({ id: svc.id, name: svc.name, basis: p.basis, usage, charged: usage, charges: [], accrue: 0, postsUntil: null, note: null });
      continue;
    }
    const charges = [...p.payments]
      .filter(([day]) => day <= c.today && paysMonth(day, p.dueDays) === month)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, amount]) => ({ day, amount: round2(amount) }));
    const charged = sum(charges.map((x) => x.amount));
    if (usage === 0 && charged === 0) continue;
    const never = p.payments.size === 0;
    rows.push({
      id: svc.id,
      name: svc.name,
      basis: p.basis,
      usage,
      charged,
      charges,
      accrue: round2(usage - charged),
      postsUntil: postsUntil(month, p.dueDays),
      note: never ? "highwater sees no card charge or invoice for this service, so the whole month is shown as unbilled. Check how it is paid." : mappingNote(p),
    });
  }
  rows.sort((a, b) => b.accrue - a.accrue || b.usage - a.usage || a.name.localeCompare(b.name));
  return {
    month,
    end,
    asOf: c.today,
    rows,
    totals: { usage: sum(rows.map((r) => r.usage)), charged: sum(rows.map((r) => r.charged)), accrue: sum(rows.map((r) => r.accrue)) },
    closed: closedMonths(c),
  };
}

// ---- reconcile: highwater's number to a figure from the books ----

export type BridgeKey = "usage" | "not-yet-charged" | "no-charge" | "earlier-usage" | "billing-difference" | "estimate-variance" | "unmapped" | "cash" | "yours" | "unexplained";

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

/** The ?rec_from=YYYY-MM&rec_to=YYYY-MM&rec_amount= a service page carries, when all three are valid. */
export function parseReconcile(q: URLSearchParams): { from: string; to: string; amount: number } | null {
  const m = (v: string | null) => (v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? `${v}-01` : null);
  const from = m(q.get("rec_from"));
  const to = m(q.get("rec_to"));
  const raw = (q.get("rec_amount") ?? "").replace(/[$,\s]/g, "");
  if (!from || !to || from > to || !/^-?\d+(\.\d{1,2})?$/.test(raw)) return null;
  return { from, to: monthEnd(to), amount: Number(raw) };
}

const monthWord = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", year: "numeric" }).format(new Date(`${m}T00:00:00Z`));

/**
 * The bridge from highwater's usage for `id` over [from, to] (whole months) to `external`: usage, minus usage whose bill
 * posts after the period, plus charges in the period for usage before it, plus each billed month's difference between its
 * charges and its usage (the estimate's variance, or what the usage API does not report, such as seats), equals the
 * charges posted in the period (cash, what the books carry); the rest is unexplained. Every line from the same rule as
 * the accruals (paysMonth). A card-paid service's usage is its charges: the bridge is one step. null: no such service.
 */
export function reconcile(c: Ctx, id: string, from: string, to: string, external: number): Bridge | null {
  const svc = c.read.services.find((s) => s.id === id);
  if (!svc) return null;
  const facts = c.read.facts;
  const p = paidOf(c.config, svc, facts);
  const months: BridgeMonth[] = [];
  for (let m = monthStart(from); m <= to; m = addMonths(m, 1)) months.push({ month: m, usage: usageOf(facts, svc, m, monthEnd(m)), paid: 0, paidDays: [], kind: p.cash ? "cash" : "none" });
  const usage = sum(months.map((m) => m.usage));
  const excluded = svc.primaryConnector && !p.cash ? sum(facts.filter((f) => f.service === id && f.connector === excludedSource(svc.primaryConnector!) && f.day >= from && f.day <= to).map((f) => f.net)) : 0;
  const lines: BridgeLine[] = [{ key: "usage", label: "highwater usage (accrued)", amount: usage, detail: `${svc.name}, ${monthWord(from)} to ${monthWord(to)}, counted on the day it happened` }];
  let cash = usage;
  if (!p.cash) {
    const posted = [...p.payments].filter(([day]) => day >= from && day <= to).sort((a, b) => a[0].localeCompare(b[0]));
    const earlier: [string, number][] = [];
    const unmapped: [string, number][] = [];
    for (const [day, amount] of posted) {
      const pm = paysMonth(day, p.dueDays);
      const m = pm ? months.find((x) => x.month === pm) : undefined;
      if (m) {
        m.paid = round2(m.paid + amount);
        m.paidDays.push(day);
      } else if (pm && pm < from) earlier.push([day, amount]);
      else unmapped.push([day, amount]);
    }
    for (const m of months) m.kind = m.paidDays.length ? "billed" : billWindow(m.month, p.dueDays).from > to ? "after" : "none";
    const after = months.filter((m) => m.kind === "after" && m.usage !== 0);
    const none = months.filter((m) => m.kind === "none" && m.usage !== 0);
    const billed = months.filter((m) => m.kind === "billed");
    const list = (xs: string[]) => xs.join(", ");
    const charges = (xs: [string, number][]) => list(xs.map(([d, a]) => `${fmtDay(d)} ${a.toFixed(2)}`));
    if (after.length) lines.push({ key: "not-yet-charged", label: "Timing: usage billed after the period", amount: -sum(after.map((m) => m.usage)), detail: `${list(after.map((m) => monthWord(m.month)))} usage: its charge posts after ${fmtDay(to)}` });
    if (earlier.length) lines.push({ key: "earlier-usage", label: "Timing: charges in the period for earlier usage", amount: sum(earlier.map((x) => x[1])), detail: `${charges(earlier)}: each pays the month before it posted` });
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
    if (unmapped.length) lines.push({ key: "unmapped", label: "Charges no billing month explains", amount: sum(unmapped.map((x) => x[1])), detail: charges(unmapped) });
    cash = sum(posted.map((x) => x[1]));
  }
  lines.push({ key: "cash", label: p.cash ? "highwater cash: the charges themselves" : "highwater cash: charges posted in the period", amount: cash, detail: p.cash ? `${svc.name} is counted from its ${p.basis === "invoice" ? "invoices" : "card charges"}: usage and cash are the same` : `Card charges or invoices that paid ${svc.name}, posted ${fmtDay(from)} to ${fmtDay(to)}`, total: true });
  // The steps add up to cash exactly (cents): a gap here would be a bug in the rule above, shown rather than hidden.
  const steps = sum(lines.filter((l) => !l.total).map((l) => l.amount));
  if (cents(steps) !== cents(cash)) lines.splice(lines.length - 1, 0, { key: "unmapped", label: "Rounding", amount: round2(cash - steps), detail: "cents left after the steps" });
  const unexplained = round2(external - cash);
  lines.push({ key: "yours", label: "Your figure", amount: round2(external), detail: "as entered", total: true });
  lines.push({ key: "unexplained", label: unexplained === 0 ? "Unexplained: none, it ties" : "Unexplained", amount: unexplained, detail: unexplained === 0 ? "" : "your figure minus highwater cash: not accounted for by any line above", total: true });
  return { service: svc, basis: p.basis, from, to, external: round2(external), lines, months, ties: unexplained === 0, excluded };
}
