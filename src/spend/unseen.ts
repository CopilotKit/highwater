import type { SpendConfig } from "../config/index.ts";
import type { AccountPayments } from "../connectors/types.ts";
import type { AccountPaymentRow, CardChargeRow } from "../db.ts";
import { addDays, fmtDay } from "../time.ts";
import { Level } from "../types.ts";
import { UNSEEN_CHECK } from "./alerts.ts";
import { outboundVendor, type Condition } from "./evaluate.ts";
import { money } from "./messages.ts";

/**
 * "Paying an account we can't see": a card charge to a connected vendor (one whose spend highwater reads from the
 * vendor's own account) that matches no payment that account shows. Our card is then funding another account of that
 * vendor, one highwater has no access to. One alert per (vendor, card), never per charge; it is updated as charges arrive.
 *
 * The account's payments (ConnectorDescription.payments):
 *   credits  the connector stores the credits bought to date each day; the first read is everything bought before it,
 *            and each later rise is a purchase between two reads.
 *   monthly  each whole month's spend as read is one bill, charged within `dueDays` of the month's end.
 * Matching is per payment, oldest first: the card charges in its window whose sum is the payment (within its fee and
 * rounding tolerance) pay it. When several sets of charges fit, all of them count as paid (never a guess); when none
 * fits, its charges are "unresolved" and not alerted. A charge is judged only once the account can show its payment
 * (graceDays; credits: on or before the newest read; monthly: from the month after the first whole month read).
 * Decisions only: run.ts reads the rows and posts, db.ts stores them.
 */

/** Days a card charge can post after the purchase it pays (Brex: pending -> posted). */
const POST_LAG_DAYS = 5;
/** Every match is good to at least this many dollars (rounding). */
const SLACK_USD = 1;
/** More candidate charges than this for one payment is not searched (2^n sets): its charges stay unresolved. */
const MAX_CANDIDATES = 16;

/** A connected vendor: a service whose spend source is the vendor's own account (not a card). */
export interface ConnectedService {
  service: string;
  name: string;
  connector: string;
  /** How the account is paid, or null: the connector cannot see it, so the check cannot run. */
  payments: AccountPayments | null;
}

/** Every service whose spend source is an enabled vendor connector (not a card connector). */
export function connectedServices(config: SpendConfig): ConnectedService[] {
  const out: ConnectedService[] = [];
  for (const s of config.services) {
    const k = s.primary_connector ? config.connectors.find((c) => c.id === s.primary_connector) : undefined;
    if (!k || !k.enabled || k.connector.describe.costType === "card") continue;
    out.push({ service: s.id, name: s.name ?? s.id, connector: k.id, payments: k.connector.describe.payments ?? null });
  }
  return out;
}

/** One payment the account shows: `amount`, paid by card charges posted from `from` (null: any time before) to `to`. */
export interface Receipt {
  label: string;
  amount: number;
  from: string | null;
  to: string;
}

export interface MonthTotal {
  month: string;
  net: number;
  firstDay: string;
}

export interface Ledger {
  receipts: Receipt[];
  /** Charges before this day are not judged (the account's data starts after them). null: no lower bound. */
  judgeFrom: string | null;
  /** Charges after this day are not judged yet (the account has not been read since). */
  judgeTo: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const nextMonth1st = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

/** Days after a month's end within which a monthly bill in arrears is charged, when the connector does not say. */
export const DEFAULT_DUE_DAYS = 45;

/**
 * The days a monthly bill in arrears for `month` (YYYY-MM or a day of it) is charged in (AccountPayments monthly): from the
 * 1st of the next month to `dueDays` after it. The one rule for which charges can pay which usage month: this check's
 * receipts and the month-end accruals (dashboard/v2/month-end.ts) both use it.
 */
export function billWindow(month: string, dueDays: number = DEFAULT_DUE_DAYS): { from: string; to: string } {
  const from = nextMonth1st(month.slice(0, 7));
  return { from, to: addDays(from, dueDays) };
}

/**
 * The account's payments as receipts, and which charges they can judge. null: the account shows none yet (no credits
 * read, no whole month read), so nothing can be judged.
 */
export function ledgerOf(p: AccountPayments, payments: AccountPaymentRow[], months: MonthTotal[], today: string): Ledger | null {
  const judgeTo = addDays(today, -p.graceDays);
  if (p.kind === "credits") {
    const reads = payments.filter((x) => x.cumulative).sort((a, b) => a.day.localeCompare(b.day));
    if (!reads.length) return null;
    const receipts: Receipt[] = [{ label: `credits bought by ${reads[0].day}`, amount: reads[0].amount, from: null, to: addDays(reads[0].day, POST_LAG_DAYS) }];
    for (let i = 1; i < reads.length; i++) {
      const bought = round2(reads[i].amount - reads[i - 1].amount);
      if (bought > 0) receipts.push({ label: `credits bought ${reads[i - 1].day} to ${reads[i].day}`, amount: bought, from: reads[i - 1].day, to: addDays(reads[i].day, POST_LAG_DAYS) });
    }
    for (const x of payments.filter((y) => !y.cumulative)) receipts.push({ label: `payment on ${x.day}`, amount: x.amount, from: x.day, to: addDays(x.day, POST_LAG_DAYS) });
    const newest = reads.at(-1)!.day;
    return { receipts, judgeFrom: null, judgeTo: newest < judgeTo ? newest : judgeTo };
  }
  // monthly: whole months before this one; a first month read from mid-month is not a whole bill.
  const current = today.slice(0, 7);
  const whole = months.filter((m, i) => m.month < current && (i > 0 || m.firstDay.endsWith("-01")));
  if (!whole.length) return null;
  const receipts = whole.map((m) => ({ label: `${m.month} bill`, amount: round2(m.net), ...billWindow(m.month, p.dueDays) }));
  return { receipts, judgeFrom: receipts[0].from, judgeTo };
}

export interface MatchResult {
  /** Charges a payment accounts for (alone, or as one of several sets that fit). */
  paid: Set<string>;
  /** Charges in the window of a payment no set of charges fits: not alerted. */
  unresolved: Set<string>;
  /** Payments no set of charges fits (paid some other way, or a fee outside the tolerance). */
  unexplained: Receipt[];
  /** Payments more than one set of charges fits. */
  ambiguous: Receipt[];
}

/** Which charges the account's payments account for (see the module comment). */
/** What a card charge bought: the charge less the vendor's fee on what it bought (a rate, at least a minimum). */
export function boughtBy(charge: number, fee: Pick<AccountPayments, "feeRate" | "feeMin">): number {
  const byRate = charge / (1 + fee.feeRate);
  return round2(charge - byRate >= fee.feeMin ? byRate : charge - fee.feeMin);
}

export function matchCharges(receipts: Receipt[], charges: Pick<CardChargeRow, "externalId" | "day" | "amount">[], p: Pick<AccountPayments, "feeRate" | "feeMin" | "tolerance">): MatchResult {
  const paid = new Set<string>();
  const unresolved = new Set<string>();
  const unexplained: Receipt[] = [];
  const ambiguous: Receipt[] = [];
  const order = [...receipts].sort((a, b) => a.to.localeCompare(b.to) || (a.from ?? "").localeCompare(b.from ?? ""));
  for (const r of order) {
    const cands = charges.filter((c) => !paid.has(c.externalId) && (r.from == null || c.day >= r.from) && c.day <= r.to);
    if (!cands.length) {
      unexplained.push(r);
      continue;
    }
    const within = Math.max(SLACK_USD, r.amount * p.tolerance);
    const bought = cands.map((c) => boughtBy(c.amount, p));
    const fits: number[] = [];
    if (cands.length <= MAX_CANDIDATES) {
      for (let mask = 1; mask < 1 << cands.length; mask++) {
        let sum = 0;
        for (let i = 0; i < cands.length; i++) if (mask & (1 << i)) sum += bought[i];
        if (Math.abs(sum - r.amount) <= within) fits.push(mask);
      }
    }
    if (!fits.length) {
      unexplained.push(r);
      for (const c of cands) unresolved.add(c.externalId);
      continue;
    }
    if (fits.length > 1) ambiguous.push(r);
    const union = fits.reduce((u, m) => u | m, 0);
    cands.forEach((c, i) => {
      if (union & (1 << i)) paid.add(c.externalId);
    });
  }
  for (const id of paid) unresolved.delete(id);
  return { paid, unresolved, unexplained, ambiguous };
}

/** What an alert of this kind holds (its evidence), so the Slack text and the dashboard's redacted text share one home. */
export interface UnseenEvidence {
  vendor: string;
  service: string;
  card: string | null;
  cardLast4: string | null;
  cardholder: string | null;
  total: number;
  since: string;
  charges: { id: string; day: string; amount: number }[];
  /** What the card bought: prepaid credits, or monthly bills (ConnectorDescription.payments.kind). Absent: credits. */
  paidFor?: "credits" | "bills";
}

const isUnseenEvidence = (e: Record<string, unknown>): e is Record<string, unknown> & UnseenEvidence =>
  typeof e.vendor === "string" && typeof e.total === "number" && typeof e.since === "string";

/** `••4242 "Ops tools"` (last four and name), or the name alone: how the alert names a card. */
export function unseenCardLabel(e: Pick<UnseenEvidence, "card" | "cardLast4">): string {
  if (e.cardLast4) return `••${e.cardLast4}${e.card && e.card !== e.cardLast4 ? ` "${e.card}"` : ""}`;
  return e.card ? `"${e.card}"` : "unknown";
}

/** "an OpenRouter", "a Datadog". */
const withArticle = (vendor: string) => `${/^[aeiou]/i.test(vendor) ? "an" : "a"} ${vendor}`;

/** The alert's title, e.g. "Credits bought for an OpenRouter account we don't monitor". Nothing admin only in it. */
export function unseenTitle(e: Pick<UnseenEvidence, "vendor" | "paidFor">): string {
  return `${e.paidFor === "bills" ? "Bills paid" : "Credits bought"} for ${withArticle(e.vendor)} account we don't monitor`;
}

/**
 * The alert's words: the one renderer for Slack, Notion and the dashboard. `redact`: for Slack, Notion and anyone on the
 * dashboard who is not an admin, the card and its holder are left out (both are admin only); the vendor, the amount and
 * the date stay.
 */
export function unseenText(e: UnseenEvidence, redact: boolean): string {
  const name = e.card && e.card !== e.cardLast4 ? `"${e.card}", ` : "";
  const card = e.cardLast4 ? `Card ••${e.cardLast4}` : e.card ? `Card "${e.card}"` : "A card";
  const who = redact ? "A card (card and holder shown to admins only)" : `${card} (${e.cardLast4 ? name : ""}${e.cardholder ?? "holder unknown"})`;
  const what = e.paidFor === "bills" ? `paid ${money(e.total, "USD", true)} of ${e.vendor} bills` : `bought ${money(e.total, "USD", true)} of ${e.vendor} credits`;
  const went = e.paidFor === "bills" ? "those payments" : "those credits";
  return `${who} ${what} since ${fmtDay(e.since)} that never showed up in the ${e.vendor} account highwater watches. So ${went} went to a different ${e.vendor} account, such as a personal one. Find out whose account it is, then either connect it to highwater or stop paying for it with this card.`;
}

/**
 * The alert's text from a stored alert's evidence, redacted or not. When the evidence is not this kind's: unredacted, the
 * stored text; redacted, never the stored text (it may name the card), but a fixed line naming the vendor (screened for
 * card digits, evaluate.ts outboundVendor), so Slack and Notion never get an empty body.
 */
export function unseenAlertText(evidence: Record<string, unknown>, redact: boolean): string {
  if (isUnseenEvidence(evidence)) return unseenText(redact ? { ...evidence, vendor: outboundVendor(evidence.vendor) } : evidence, redact);
  if (!redact) return typeof evidence.text === "string" ? evidence.text : "";
  return `A card (card and holder shown to admins only) paid ${outboundVendor(evidence.vendor)} for an account highwater does not watch. The details are on the dashboard's alerts page.`;
}

/** The alert's title from a stored alert's evidence (unseenTitle, vendor screened for card digits); null when the evidence is not this kind's. */
export function unseenAlertTitle(evidence: Record<string, unknown>): string | null {
  if (!isUnseenEvidence(evidence)) return null;
  return unseenTitle({ vendor: outboundVendor(evidence.vendor), paidFor: evidence.paidFor });
}

export interface UnseenInput {
  config: SpendConfig;
  /** Card charges to the connected services. */
  charges: CardChargeRow[];
  /** Account payments of the connected services. */
  payments: AccountPaymentRow[];
  /** Monthly-billed services: their spend source's month totals. */
  months: Map<string, MonthTotal[]>;
  today: string;
}

/** Per connected service: what the check saw and decided (logged as `unseen_account_checked`). */
export interface UnseenServiceResult {
  service: string;
  connector: string;
  state: "checked" | "skipped";
  reason?: string;
  receipts?: number;
  unexplained?: string[];
  ambiguous?: string[];
  charges?: number;
  judged?: number;
  paid?: number;
  pending?: number;
  unresolved?: number;
  unseen?: number;
  cards?: string[];
}

const cardKeyOf = (c: Pick<CardChargeRow, "card" | "cardLast4">) => c.cardLast4 ?? c.card ?? "unknown";

/** The open conditions (one per vendor and card that pays an account highwater cannot see), and what each service showed. */
export function unseenAccountConditions(i: UnseenInput): { conditions: Condition[]; results: UnseenServiceResult[] } {
  const conditions: Condition[] = [];
  const results: UnseenServiceResult[] = [];
  for (const s of connectedServices(i.config)) {
    if (!s.payments) {
      results.push({ service: s.service, connector: s.connector, state: "skipped", reason: "the connector cannot see how the account is paid" });
      continue;
    }
    const charges = i.charges.filter((c) => c.service === s.service && c.amount > 0);
    const ledger = ledgerOf(s.payments, i.payments.filter((p) => p.service === s.service && p.connector === s.connector), i.months.get(s.service) ?? [], i.today);
    if (!ledger) {
      results.push({ service: s.service, connector: s.connector, state: "skipped", reason: "the account has shown no payments yet", charges: charges.length });
      continue;
    }
    const judged = charges.filter((c) => (ledger.judgeFrom == null || c.day >= ledger.judgeFrom) && c.day <= ledger.judgeTo);
    const m = matchCharges(ledger.receipts, charges, s.payments);
    const unseen = judged.filter((c) => !m.paid.has(c.externalId) && !m.unresolved.has(c.externalId));
    const byCard = new Map<string, CardChargeRow[]>();
    for (const c of unseen) byCard.set(cardKeyOf(c), [...(byCard.get(cardKeyOf(c)) ?? []), c]);
    for (const [key, list] of byCard) {
      const first = list[0];
      const category = i.config.services.find((x) => x.id === s.service)?.category ?? null;
      const e: UnseenEvidence = {
        vendor: s.name,
        service: s.service,
        card: first.card,
        cardLast4: first.cardLast4,
        cardholder: list.find((c) => c.cardholder)?.cardholder ?? null,
        total: round2(list.reduce((t, c) => t + c.amount, 0)),
        since: list.reduce((d, c) => (c.day < d ? c.day : d), first.day),
        charges: list.map((c) => ({ id: c.externalId, day: c.day, amount: c.amount })),
        paidFor: s.payments.kind === "monthly" ? "bills" : "credits",
      };
      conditions.push({
        check: UNSEEN_CHECK,
        scope: { key: `unseen:${s.service}:${key}`, label: s.name, level: "service", service: s.service, category, owner: null, kind: null },
        level: Level.WARN,
        // Slack and Notion get the redacted words; the dashboard renders the card and holder for admins from the evidence.
        text: unseenText(e, true),
        evidence: { ...e, title: unseenTitle(e) },
        since: new Date(`${e.since}T12:00:00Z`),
      });
    }
    results.push({
      service: s.service,
      connector: s.connector,
      state: "checked",
      receipts: ledger.receipts.length,
      unexplained: m.unexplained.map((r) => `${r.label} ${money(r.amount, "USD", true)}`),
      ambiguous: m.ambiguous.map((r) => `${r.label} ${money(r.amount, "USD", true)}`),
      charges: charges.length,
      judged: judged.length,
      paid: judged.filter((c) => m.paid.has(c.externalId)).length,
      pending: charges.length - judged.length,
      unresolved: judged.filter((c) => m.unresolved.has(c.externalId)).length,
      unseen: unseen.length,
      cards: [...byCard.keys()],
    });
  }
  return { conditions, results };
}
