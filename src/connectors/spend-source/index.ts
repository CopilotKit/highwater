import { boolean, list, object, record, string, type Schema } from "../../config/schema.ts";
import { fact } from "../facts.ts";
import { AmountCounter, fromCents, parseCents } from "../money.ts";
import { viaRaw } from "../raw.ts";
import { emptyOutput, LEDGER_DECLINE_PREFIX, type CardChargeInput, type CardInput, type CollectContext, type CollectOutput, type Connector, type ConnectorDescription, type DeriveContext, type FactInput, type FetchOutput, type HeldChargeInput, type PaymentEventInput, type RawRecord } from "../types.ts";
import { classifyCharge, cleanDescriptor, excludeRuleSchema, mergeReviews, merchantRuleSchema, personalSchema, PERSONAL_REASON, reviewedChargeSchema, type ClassifyOptions, type ReviewedCharge } from "./classify.ts";

/**
 * SpendSource: the abstraction for card and payment ledgers (Brex first; Plaid, Ramp and Mercury experimental; Rippling later). The
 * adapter reads its vendor (`fetch`, raw records as the vendor sent them) and maps those records onto the normalized
 * ledger below (`normalize`). Everything else is common and lives here: the card rules, reviewed charges and
 * personal-looking charges (classify.ts), charge facts on the cash basis, held charges, per-charge card rows (the
 * unseen-account check), cards with their limits, declines as payment events, cardholders, and the logs.
 */

/** One settled card transaction, normalized. */
export interface LedgerCharge {
  /** The ledger's transaction id (reviewed_charges match on it). */
  id: string;
  /** Purchases are usage; refunds and chargebacks are refunds; anything else (fees, transfers) is skipped. */
  kind: "usage" | "refund" | null;
  /** The posted day (YYYY-MM-DD), or null when unknown (skipped). */
  date: string | null;
  /** The settled USD amount in cents as the vendor sent it (parsed here; a bad one is counted), or null when the charge has no USD amount. */
  usd: { cents: unknown } | null;
  /** The statement descriptor, e.g. "VERCEL INC.". */
  descriptor: string;
  /** The vendor's cleaned merchant name ("" when none). */
  merchantName: string;
  mcc: string | null;
  cardId: string | null;
}

/** One card, normalized. */
export interface LedgerCard {
  id: string;
  /** The name card rules match: the card's name, else its last four, else its id. */
  ruleName: string;
  /** How the card is shown: its name, else "card ending 1234", else its id. */
  displayName: string;
  last4: string | null;
  /** The ledger user the card is issued to (card_owners can name them). */
  userId: string | null;
  /** false: terminated (not listed with the cards). */
  active: boolean;
  limitCents: unknown;
  availableCents: unknown;
  period: string | null;
  currency: string;
}

export interface LedgerUser {
  id: string;
  name: string;
}

/** A declined card attempt, normalized (a failed payment event). */
export interface LedgerDecline {
  id: string;
  descriptor: string;
  mcc: string | null;
  /**
   * What the merchant tried to charge, in USD cents, when known. null when the ledger has no usable USD amount (none
   * given, or for Brex only a $0.00 original amount, which cannot be a card check); a USD amount that does not read is
   * passed as given (attemptedAmount logs it). Not the billed amount: a ledger bills nothing on a decline. A decline is
   * never spend; this amount is for the alert and its level only.
   */
  attemptedUsdCents: unknown;
  /** Why it was declined, in plain words ("card budget limit reached"), when the ledger says. */
  reason: string | null;
  /** The ledger card it was tried on, when the ledger says. */
  cardId: string | null;
  /** When it was attempted (ISO date-time; 0 when unknown). */
  seenAt: string | number;
}

/** A ledger read as normalized records. */
export interface LedgerRead {
  charges: LedgerCharge[];
  cards: LedgerCard[];
  users: LedgerUser[];
  declines: LedgerDecline[];
}

/** What a card shows on its charges: the name rules match, its last four, and who holds it. */
export interface CardInfo {
  name: string;
  last4: string | null;
  holder: string | null;
}

/** The common options of every spend source (an adapter adds its `auth`). */
export interface SpendSourceOptions extends ClassifyOptions {
  /** Answers about single charges, by the ledger's transaction id (classify.ts ReviewedCharge). */
  reviewed_charges?: ClassifyOptions["reviewed"];
  /** Read declined card attempts as failed payments. Default true. */
  declines?: boolean;
  /** Who holds a card, by its last four digits ("4242") or by the ledger user it is issued to. Wins over the ledger's user name. */
  card_owners?: Record<string, string>;
}

/** The common options schema; `cardOwnerKey` is the adapter's pattern for card_owners keys (last four or a user id). */
export function spendSourceOptions<A>(cardOwnerKey: RegExp, auth: Schema<A>) {
  return object({
    reviewed_charges: list(reviewedChargeSchema),
    merchants: list(merchantRuleSchema),
    exclude: list(excludeRuleSchema),
    declines: boolean(true),
    personal: personalSchema,
    card_owners: record(string(), { keyPattern: cardOwnerKey }),
    auth,
  });
}

/**
 * Each card's name, last four and holder. The holder is the configured owner of its last four, else of its user,
 * else that user's name in the ledger (empty when the token cannot read users), else unknown (null).
 */
export function cardInfo(cards: LedgerCard[], users: LedgerUser[], owners: Record<string, string> = {}): Map<string, CardInfo> {
  const names = new Map(users.map((u) => [u.id, u.name]));
  return new Map(
    cards.map((c) => {
      const holder = (c.last4 ? owners[c.last4] : undefined) ?? (c.userId ? (owners[c.userId] ?? names.get(c.userId)) : undefined) ?? null;
      return [c.id, { name: c.ruleName, last4: c.last4, holder: holder || null }];
    }),
  );
}

/** How one read was classified: charges per service, excluded per reason, unclassified per merchant. */
export interface LedgerCounts {
  services: Record<string, number>;
  excluded: Record<string, number>;
  unclassified: Record<string, number>;
  /** Personal-looking charges per cardholder ("unknown" when the holder is not known). */
  personal: Record<string, number>;
  /** Charges a reviewed_charges answer classified, by verdict. */
  reviewed: Record<string, number>;
}

export interface LedgerFacts {
  facts: FactInput[];
  held: HeldChargeInput[];
  /** Each purchase that maps to a service, with its card (refunds are not purchases). */
  charges: CardChargeInput[];
  counts: LedgerCounts;
  nonUsd: number;
  invalidAmounts: number;
}

const bump = (m: Record<string, number>, k: string) => {
  m[k] = (m[k] ?? 0) + 1;
};

/**
 * Settled charges -> charge facts (the cash basis) on the posted day, one line item under the service the merchant
 * maps to (classify.ts). Purchases are usage; refunds are negative refund facts. Excluded and unclassified charges are
 * returned as `held`, never as facts. A charge with no USD amount is skipped and counted in `nonUsd` (never stored as
 * dollars); an unreadable amount is counted in `invalidAmounts`. `stored`: reviews from the database (charge_review),
 * applied after the config's reviewed_charges (mergeReviews: the config wins).
 */
export function toLedgerFacts(charges: LedgerCharge[], o: SpendSourceOptions, cards: Map<string, CardInfo>, stored: ReviewedCharge[] = []): LedgerFacts {
  const facts: FactInput[] = [];
  const held: HeldChargeInput[] = [];
  const cardCharges: CardChargeInput[] = [];
  const counts: LedgerCounts = { services: {}, excluded: {}, unclassified: {}, personal: {}, reviewed: {} };
  const money = new AmountCounter();
  let nonUsd = 0;
  // Reviewed charges (config reviewed_charges, then stored reviews) go before every rule.
  const rules: ClassifyOptions = { ...o, reviewed: mergeReviews(o.reviewed_charges ?? o.reviewed, stored) };
  const reviewedIds = new Set((rules.reviewed ?? []).map((r) => r.id));
  for (const t of charges) {
    const { kind, date } = t;
    if (!kind || !date) continue;
    if (!t.usd) {
      nonUsd++;
      continue;
    }
    const c = money.read(t.usd.cents);
    if (c == null) continue;
    const usd = c / 100;
    const signed = kind === "refund" ? -Math.abs(usd) : usd;
    const descriptor = t.descriptor;
    const card = t.cardId ? cards.get(t.cardId) : undefined;
    const cardName = t.cardId ? (card?.name ?? t.cardId) : null;
    const mcc = t.mcc;
    const cls = classifyCharge({ id: t.id, descriptor, merchantName: t.merchantName, mcc, cardName, amount: signed }, rules);
    if (cls.disposition === "service") {
      bump(counts.services, cls.service);
      facts.push(fact({ service: cls.service, date, kind, basis: "charge", path: [cls.item], net: signed }));
      if (kind === "usage") cardCharges.push({ externalId: t.id, service: cls.service, date, amount: signed, card: cardName, cardLast4: card?.last4 ?? null, cardholder: card?.holder ?? null, item: cls.item.name, cardId: t.cardId });
      continue;
    }
    if (reviewedIds.has(t.id)) bump(counts.reviewed, cls.disposition === "excluded" && cls.reason === PERSONAL_REASON ? "personal" : "business");
    if (cls.disposition === "excluded") {
      bump(counts.excluded, cls.reason);
      if (cls.reason === PERSONAL_REASON) bump(counts.personal, card?.holder ?? "unknown");
    } else bump(counts.unclassified, descriptor);
    held.push({ externalId: t.id, date, merchant: descriptor, mcc, card: cardName, amount: signed, currency: "USD", disposition: cls.disposition, reason: cls.disposition === "excluded" ? cls.reason : null, detail: cls.disposition === "excluded" ? (cls.detail ?? null) : null, cardLast4: card?.last4 ?? null, cardholder: card?.holder ?? null });
  }
  return { facts, held, charges: cardCharges, counts, nonUsd, invalidAmounts: money.invalid };
}

/**
 * A decline's attempted amount in dollars, from the ledger's USD cents, when it is known: whole cents (money.ts
 * parseCents: an integer in the safe range, not "1e3" or a fraction) and not negative. So "exactly $0.00" (a card
 * check, evaluate.ts isZeroDecline) is decided here, on integer cents, never by numeric(18,2) rounding a fraction of a
 * cent to 0.00 when it is stored. `unknown`: why it is not known, for the read's log: no usable USD amount, or one that
 * does not read (not whole cents, negative, out of range, not a number).
 */
export function attemptedAmount(cents: unknown): { amount: number | null; unknown: "no_usd_amount" | "invalid_amount" | null } {
  if (cents == null) return { amount: null, unknown: "no_usd_amount" };
  const n = parseCents(cents);
  return n != null && n >= 0 ? { amount: n === 0 ? 0 : n / 100, unknown: null } : { amount: null, unknown: "invalid_amount" };
}

/**
 * Declines -> "declined" payment events, one each, with the amount the merchant tried to charge, the reason, and the
 * card (name, last four, holder) when the ledger names it. The vendor is the service the merchant maps to (classify.ts,
 * by merchant only, so a decline maps the same whichever card it was tried on), else the cleaned descriptor.
 */
export function toDeclines(declines: LedgerDecline[], o: ClassifyOptions, cards: Map<string, CardInfo> = new Map()): PaymentEventInput[] {
  return declines.map((d) => {
    const { amount } = attemptedAmount(d.attemptedUsdCents);
    const cls = classifyCharge({ descriptor: d.descriptor, merchantName: "", mcc: d.mcc, cardName: null, amount }, o);
    const vendor = cls.disposition === "service" ? cls.service : cleanDescriptor(d.descriptor) || d.descriptor;
    const card = d.cardId ? cards.get(d.cardId) : undefined;
    return {
      externalId: `${LEDGER_DECLINE_PREFIX}${d.id}`,
      vendor,
      type: "declined",
      amount,
      currency: amount != null ? "USD" : null,
      attempted: amount != null,
      card: card?.name ?? null,
      cardLast4: card?.last4 ?? null,
      cardholder: card?.holder ?? null,
      reason: d.reason,
      seenAt: new Date(d.seenAt),
      summary: `card declined at ${d.descriptor}`,
    };
  });
}

/** Active cards with their limits. */
export function toCards(cards: LedgerCard[]): CardInput[] {
  return cards.filter((c) => c.active).map((c) => ({ externalId: c.id, name: c.displayName, limit: fromCents(c.limitCents), available: fromCents(c.availableCents), period: c.period, currency: c.currency }));
}

/** A spend source's reviewed_charges (its parsed options): each transaction id and whether it is cleared as business. */
export function reviewedChargeIds(options: unknown): { id: string; business: boolean }[] {
  const list = options && typeof options === "object" && "reviewed_charges" in options ? options.reviewed_charges : null;
  return Array.isArray(list) ? list.flatMap((r: unknown) => (r && typeof r === "object" && "id" in r && typeof r.id === "string" ? [{ id: r.id, business: !("verdict" in r && r.verdict === "personal") }] : [])) : [];
}

/**
 * Every reviewed-business transaction id across the configured spend sources (the admin overview's reviewed count): any
 * connector with the SpendSource capability (Connector.reviewedCharges), whatever its vendor.
 */
export function reviewedIdsOf(connectors: { connector: Connector; options: unknown }[]): string[] {
  return connectors.flatMap((k) => k.connector.reviewedCharges?.(k.options) ?? []).flatMap((r) => (r.business ? [r.id] : []));
}

/**
 * Every transaction id the configured spend sources' reviewed_charges name, whatever the verdict: those charges are
 * decided by the config, never by a review given in the dashboard (classify.ts mergeReviews).
 */
export function configuredReviewIdsOf(connectors: { connector: Connector; options: unknown }[]): string[] {
  return connectors.flatMap((k) => k.connector.reviewedCharges?.(k.options) ?? []).map((r) => r.id);
}

/** The common derive: a normalized ledger read -> facts, held charges, card charges, cards and declines. No vendor call. */
export function deriveLedger(source: string, read: LedgerRead, ctx: DeriveContext<SpendSourceOptions>): CollectOutput {
  const out = emptyOutput();
  const info = cardInfo(read.cards, read.users, ctx.options.card_owners);
  const holders = [...info.values()].filter((c) => c.holder).length;
  ctx.log({ event: `${source}_cardholders`, cards: info.size, known: holders, unknown: info.size - holders, configured: Object.keys(ctx.options.card_owners ?? {}).length });
  const r = toLedgerFacts(read.charges, ctx.options, info, ctx.chargeReviews);
  out.facts = r.facts;
  out.held = r.held;
  out.cardCharges = r.charges;
  out.cards = toCards(read.cards);
  out.paymentEvents = toDeclines(read.declines, ctx.options, info);
  // A decline whose attempted amount is unknown is still stored (it alerts as CRITICAL); the read logs each by its id, and counts why.
  const unknown = read.declines.map((d) => attemptedAmount(d.attemptedUsdCents).unknown);
  read.declines.forEach((d, i) => unknown[i] && ctx.log({ event: `${source}_decline_amount_unknown`, id: d.id, reason: unknown[i] }));
  // Charges with no USD amount or an unreadable amount are not stored: the read is not complete.
  out.unreadable = r.nonUsd + r.invalidAmounts;
  ctx.log({ event: `${source}_classified`, from: ctx.window.from, to: ctx.window.to, transactions: read.charges.length, facts: out.facts.length, services: r.counts.services, excluded: r.counts.excluded, unclassified: r.counts.unclassified, personal: r.counts.personal, reviewed: r.counts.reviewed, stored_reviews: ctx.chargeReviews?.length ?? 0, held: r.held.length, card_charges: r.charges.length, declines: out.paymentEvents.length, declines_no_usd_amount: unknown.filter((u) => u === "no_usd_amount").length, declines_invalid_amount: unknown.filter((u) => u === "invalid_amount").length, skipped_non_usd: r.nonUsd, invalid_amounts: r.invalidAmounts, unreadable: out.unreadable });
  return out;
}

/** What a ledger adapter implements: its description, options, the vendor read, and the map onto the normalized ledger. */
export interface SpendSourceAdapter<O extends SpendSourceOptions> {
  describe: ConnectorDescription;
  options: Schema<O>;
  fetch(ctx: CollectContext<O>): Promise<FetchOutput>;
  /** Raw records (as `fetch` stored them) -> the normalized ledger. Pure. */
  normalize(records: RawRecord[]): LedgerRead;
}

/** A ledger adapter as a Connector: the common derive over the adapter's normalize. */
export function spendSource<O extends SpendSourceOptions>(a: SpendSourceAdapter<O>): Connector<O> {
  const derive = (records: RawRecord[], ctx: DeriveContext<O>) => deriveLedger(a.describe.type, a.normalize(records), ctx);
  return {
    describe: a.describe,
    options: a.options,
    serviceRefs: (o) => o.merchants.map((m, i) => ({ path: `merchants[${i}].service`, id: m.service })),
    reviewedCharges: reviewedChargeIds,
    fetch: a.fetch,
    derive,
    collect: viaRaw(a.fetch, derive),
  };
}
