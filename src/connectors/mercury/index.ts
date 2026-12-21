import { envName, object, oneOf } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { ApiError, listField, unexpectedShape } from "../../http.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { entityRecords, payloads } from "../raw.ts";
import { spendSource, spendSourceOptions, type LedgerCard, type LedgerCharge, type LedgerRead, type LedgerUser, type SpendSourceOptions } from "../spend-source/index.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";
import { historyCap } from "../history.ts";
import { daysBetween } from "../../time.ts";

/**
 * Mercury: an EXPERIMENTAL SpendSource adapter (spend-source/index.ts holds every rule). It reads cards, users and card
 * transactions with the Mercury API (GET /api/v1/cards, /users and /transactions) and maps them onto the normalized
 * ledger. It was built from Mercury's API reference and tested against fixtures only: no real Mercury account has read
 * through it yet (docs/connectors.md, "Experimental: needs testers").
 *
 * What the reference documents, and what it leaves open (each open point is listed in docs/connectors.md):
 * - Card purchases are the kinds creditCardTransaction and debitCardTransaction. A card refund is a creditCardCredit or
 *   debitCardCredit that shows it is a merchant refund: a merchant MCC, or a MerchantRefundToOriginalCharge link to the
 *   charge. Any other card credit (a card balance payment, cashback) is not spend, and `mercury_read` counts it
 *   (`credits_not_refund`). The reference names the kinds but does not describe them.
 * - The sign of Transaction.amount is not documented. The kind decides usage or refund and the amount is used unsigned,
 *   with one exception: a card purchase kind with money coming in (a positive amount, the opposite of the guess) is
 *   never booked as spend. It is a refund only with the same refund evidence as a card credit, else it is skipped and
 *   counted (`purchases_sign_skipped`). `mercury_read` counts every card row whose sign is not the guess as
 *   `sign_unexpected`.
 * - MCC: merchant.categoryCode. Cardholder: the card's userId, named by GET /users.
 * - No declined attempts are listed, so there are none.
 */
const SOURCE = "mercury";
/** Mercury hosts by auth.environment. A sandbox token works only on the sandbox host. */
const HOSTS = { production: "https://api.mercury.com/api/v1", sandbox: "https://api-sandbox.mercury.com/api/v1" } as const;
/** Every list endpoint allows up to 1000 a page. */
const PAGE_SIZE = 1000;
/** Pages of the card and user lists, and the least the transactions read may read. */
const MAX_PAGES = 100;
/**
 * Pages (1000 rows each) per day of the window the transactions read may read: its page cap is this times the days
 * in the window, both ends included (daysBetween + 1), and at least MAX_PAGES, so a long backfill gets room in
 * proportion instead of failing at a fixed cap. Past the cap the read fails loudly
 * (`page_cap_hit`), never storing part of it.
 */
const PAGES_PER_DAY = 1;

/** The common spend source options, card_owners keyed by last four or Mercury user id, the token and the environment. */
export interface MercuryOptions extends SpendSourceOptions {
  auth: { token_env: string; environment: "production" | "sandbox" };
}

const optionsSchema = spendSourceOptions(/^(\d{4}|[A-Za-z0-9_-]{8,})$/, object({ token_env: envName("MERCURY_API_TOKEN"), environment: oneOf(["production", "sandbox"] as const, "production") }));

/** Transaction from GET /api/v1/transactions (Mercury OpenAPI). `amount` is in the account's currency (USD), in dollars. */
export interface MercuryTransaction {
  id: string;
  amount?: number | null;
  kind?: string | null;
  status?: string | null;
  createdAt?: string | null;
  /** When it posted; null while pending. */
  postedAt?: string | null;
  counterpartyName?: string | null;
  bankDescription?: string | null;
  accountId?: string | null;
  /** The card behind a card payment or refund; null otherwise (card fees too). */
  cardId?: string | null;
  merchant?: { categoryCode?: string | null; category?: string | null; currency?: string | null; amount?: number | null } | null;
  /** Links to other transactions; a merchant refund links to its charge (relationKind MerchantRefundToOriginalCharge). */
  relatedTransactions?: { id?: string | null; relationKind?: string | null }[] | null;
  details?: { creditCardInfo?: { id?: string | null } | null; debitCardInfo?: { id?: string | null } | null } | null;
}

/** Card from GET /api/v1/cards. */
export interface MercuryCard {
  id: string;
  lastFour?: string | null;
  nickname?: string | null;
  nameOnCard?: string | null;
  userId?: string | null;
  status?: string | null;
  kind?: string | null;
  spendLimit?: { amountCents?: number | null; interval?: string | null } | null;
}

/** User from GET /api/v1/users. */
export interface MercuryUser {
  userId: string;
  firstName?: string | null;
  lastName?: string | null;
}

/** Raw record kinds: transactions by id on their posted (else created) day, cards and users by id. */
export const MERCURY_KINDS = { transaction: "mercury.transaction", card: "mercury.card", user: "mercury.user" } as const;

/** Card purchases, and card credits (a refund only with refund evidence, isMerchantRefund). Every other kind is not card spend. */
const CARD_USAGE = new Set(["creditCardTransaction", "debitCardTransaction"]);
const CARD_CREDIT = new Set(["creditCardCredit", "debitCardCredit"]);
/** The documented relation from a merchant refund to the charge it refunds. */
const REFUND_LINK = "MerchantRefundToOriginalCharge";
/** Statuses that never become a charge: not posted yet, or never settled. */
const NOT_SETTLED = new Set(["pending", "cancelled", "failed", "reversed", "blocked"]);
/** Card statuses that are gone for good (not listed with the cards). */
const CLOSED = new Set(["cancelled", "expired", "singleUseConsumed"]);

/**
 * Dollars (a number, as Mercury sends money) to whole cents, unsigned. Float error (1.1 * 100 = 110.00000000000001) is
 * absorbed; anything else is null, counted as unreadable by the ledger (invalid_amounts): a missing amount, a value
 * that is not a number, or a fraction of a cent (never rounded away).
 */
const unsignedCents = (v: unknown): number | null => {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const cents = Math.abs(v) * 100;
  const whole = Math.round(cents);
  return Math.abs(cents - whole) < 1e-6 ? whole : null;
};

/** A card credit that shows it is a merchant refund: a merchant MCC, or a link to the charge it refunds. */
const isMerchantRefund = (t: MercuryTransaction) => !!t.merchant?.categoryCode || !!t.relatedTransactions?.some((r) => r?.relationKind === REFUND_LINK);

/** A card purchase kind with money coming in: the opposite of the guess (purchases negative), so never usage. */
const purchaseComingIn = (t: MercuryTransaction) => CARD_USAGE.has(t.kind ?? "") && typeof t.amount === "number" && t.amount > 0;

/** A Mercury card on the ledger: rules match its nickname, else its last four, else its id. */
export function ledgerCard(c: MercuryCard): LedgerCard {
  return {
    id: c.id,
    ruleName: c.nickname || c.lastFour || c.id,
    displayName: c.nickname || (c.lastFour ? `card ending ${c.lastFour}` : c.id),
    last4: c.lastFour ?? null,
    userId: c.userId ?? null,
    active: !CLOSED.has(c.status ?? ""),
    limitCents: c.spendLimit?.amountCents ?? null,
    availableCents: null,
    period: c.spendLimit?.interval ?? null,
    currency: "USD",
  };
}

/** A Mercury user on the ledger: first and last name. */
export const ledgerUser = (u: MercuryUser): LedgerUser => ({ id: u.userId, name: [u.firstName, u.lastName].filter(Boolean).join(" ") });

/**
 * A Mercury transaction on the ledger. A posted card purchase is usage, and a posted card credit with refund evidence
 * (isMerchantRefund) is a refund. A card purchase kind with money coming in (purchaseComingIn) is a refund with that
 * evidence and skipped without it, never usage: booking it as spend would add a refund to the total; pending, failed, cancelled, reversed and blocked transactions are skipped, as is a
 * card credit without that evidence and every kind that is not a card purchase or credit (ACH, wires, transfers, fees).
 * The amount is the unsigned USD cents (the ledger signs a refund; a missing or unreadable one is counted there). The
 * posted day is the UTC day of postedAt.
 */
export function ledgerCharge(t: MercuryTransaction): LedgerCharge {
  const posted = !!t.postedAt && !NOT_SETTLED.has(t.status ?? "");
  const refund = isMerchantRefund(t);
  const kind = !posted ? null : purchaseComingIn(t) ? (refund ? "refund" : null) : CARD_USAGE.has(t.kind ?? "") ? "usage" : CARD_CREDIT.has(t.kind ?? "") && refund ? "refund" : null;
  return {
    id: t.id,
    kind,
    date: t.postedAt?.slice(0, 10) ?? null,
    usd: { cents: unsignedCents(t.amount) },
    descriptor: t.bankDescription || t.counterpartyName || "(unknown merchant)",
    merchantName: t.counterpartyName ?? "",
    mcc: t.merchant?.categoryCode ?? null,
    cardId: t.cardId ?? t.details?.creditCardInfo?.id ?? t.details?.debitCardInfo?.id ?? null,
  };
}

/** A card row whose sign is not the guess (purchases negative, credits positive): what testers are asked to report. */
const signUnexpected = (t: MercuryTransaction) => typeof t.amount === "number" && ((CARD_USAGE.has(t.kind ?? "") && t.amount > 0) || (CARD_CREDIT.has(t.kind ?? "") && t.amount < 0));

/** Stored Mercury records -> the normalized ledger. Mercury lists no declines. */
export function normalizeMercury(records: RawRecord[]): LedgerRead {
  return {
    cards: payloads<MercuryCard>(records, MERCURY_KINDS.card).map(ledgerCard),
    users: payloads<MercuryUser>(records, MERCURY_KINDS.user).map(ledgerUser),
    charges: payloads<MercuryTransaction>(records, MERCURY_KINDS.transaction).map(ledgerCharge),
    declines: [],
  };
}

/** Every page of a Mercury list: `field` holds the items, `page.nextPage` the id to start after (none on the last page). */
function pages<T>(client: VendorClient, path: string, field: string, query: Record<string, string>, maxPages?: number): Promise<T[]> {
  return client.pages<T, string>(path, async (cursor) => {
    const q = new URLSearchParams({ ...query, limit: String(PAGE_SIZE), ...(cursor ? { start_after: cursor } : {}) });
    const body = await client.get(`${path}?${q}`, { path });
    const items = listField<T>(body, field, SOURCE, path);
    const page = (body as { page?: unknown }).page;
    if (page != null && typeof page !== "object") throw unexpectedShape(SOURCE, path);
    const next = (page as { nextPage?: unknown } | null)?.nextPage;
    return { items, next: typeof next === "string" && next && items.length ? next : null };
  }, maxPages);
}

/**
 * Every Mercury user, to name cardholders. Users are a side read, as on Brex: an HTTP 403 (a token that cannot read
 * users), 404 or 5xx (after retries) is logged (`mercury_users_unreadable`) and read as none; holders then come from
 * card_owners only. Any other error fails the read: a 401 (a bad token), another 4xx, a network failure, a changed
 * response shape and the page cap.
 */
async function readUsers(ctx: CollectContext<MercuryOptions>, client: VendorClient): Promise<MercuryUser[]> {
  const started = Date.now();
  try {
    return await pages<MercuryUser>(client, "/users", "users", {});
  } catch (e) {
    if (!(e instanceof ApiError) || e.status === null || !(e.status === 403 || e.status === 404 || e.status >= 500)) throw e;
    const reason = e.status === 403 ? "token cannot read users; cardholders come from card_owners only" : `${e.message}; cardholders come from card_owners only`;
    ctx.log({ event: "mercury_users_unreadable", status: e.status, reason, ms: Date.now() - started });
    return [];
  }
}

/**
 * The vendor read: cards, users, and every transaction posted in the window (postedStart, and postedEnd at the last
 * instant of the window's last UTC day, so a backfill range never reads on to today). No rule applies here. An auth or
 * API error fails the read (ApiError: source, path and status only); nothing is stored. The filter is on postedAt, so a
 * pending (unposted) row is not expected in the read: it is read once it posts. So the read counts no pending rows.
 */
async function fetchMercury(ctx: CollectContext<MercuryOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const token = ctx.secrets.token_env?.trim();
  if (!token) throw new ConnectorError(`mercury: env var ${ctx.options.auth.token_env} is empty`);
  const client = vendorClient({ source: SOURCE, base: HOSTS[ctx.options.auth.environment], headers: { ...bearer(token), Accept: "application/json" }, fetchImpl: ctx.fetchImpl, log: ctx.log, maxPages: MAX_PAGES });
  const cards = await pages<MercuryCard>(client, "/cards", "cards", {});
  const users = await readUsers(ctx, client);
  const txs = await pages<MercuryTransaction>(client, "/transactions", "transactions", { postedStart: ctx.window.from, postedEnd: `${ctx.window.to}T23:59:59.999Z` }, Math.max(MAX_PAGES, Math.ceil(PAGES_PER_DAY * (daysBetween(ctx.window.from, ctx.window.to) + 1))));
  const dayOf = (t: MercuryTransaction) => (t.postedAt ?? t.createdAt)?.slice(0, 10) ?? null;
  const records = [
    ...entityRecords(MERCURY_KINDS.card, cards, (c) => c.id),
    ...entityRecords(MERCURY_KINDS.user, users, (u) => u.userId),
    ...entityRecords(MERCURY_KINDS.transaction, txs, (t) => t.id, dayOf),
  ];
  const card = txs.filter((t) => CARD_USAGE.has(t.kind ?? "") || CARD_CREDIT.has(t.kind ?? ""));
  // Card credits read as not spend (no merchant MCC, no refund link): card balance payments, cashback, or a refund
  // without the evidence. Testers are asked to report this count.
  const notRefund = card.filter((t) => CARD_CREDIT.has(t.kind ?? "") && !isMerchantRefund(t)).length;
  // Card purchase kinds with money coming in and no refund evidence: skipped, never spend (ledgerCharge).
  const purchasesSignSkipped = card.filter((t) => purchaseComingIn(t) && !isMerchantRefund(t)).length;
  ctx.log({ event: "mercury_read", from: ctx.window.from, to: ctx.window.to, environment: ctx.options.auth.environment, cards: cards.length, users: users.length, transactions: txs.length, card_transactions: card.length, credits_not_refund: notRefund, sign_unexpected: card.filter(signUnexpected).length, purchases_sign_skipped: purchasesSignSkipped, ms: Date.now() - started });
  return { records, complete: [MERCURY_KINDS.transaction], unreadable: 0 };
}

export const mercury: Connector<MercuryOptions> = spendSource<MercuryOptions>({
  describe: {
    type: "mercury",
    vendor: "mercury",
    name: "Mercury (experimental)",
    defaultCategory: "payments-billing",
    costType: "card",
    kinds: ["sku", "other"],
    credentials: [{ option: "token_env", what: "Mercury API token (Settings > API tokens), with its secret-token: prefix", scope: "Read Only token (accounts, cards, transactions, users)", readOnly: true, required: true }],
    everyHours: 1,
    settleDays: 3,
    rereadDays: 10,
    // https://docs.mercury.com/reference/listtransactions : postedStart/postedEnd, no documented history limit.
    history: historyCap("Mercury documents no history limit for transactions"),
    // Card charges post a few days after the swipe (pending -> posted), as on Brex.
    lookback: { days: 10 },
    // 1: each card charge's line item and card id (card_charge.item, card_id: migration 011) for the By person card: stored history is rebuilt once.
    deriveVersion: 1,
    experimental: "the Mercury spend source is experimental and needs testers: no real Mercury account has been read through it yet (docs/connectors.md)",
  },
  options: optionsSchema,
  fetch: fetchMercury,
  normalize: normalizeMercury,
});
