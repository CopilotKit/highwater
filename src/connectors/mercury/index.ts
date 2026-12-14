import { envName, object, oneOf } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { ApiError, listField, unexpectedShape } from "../../http.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { entityRecords, payloads } from "../raw.ts";
import { spendSource, spendSourceOptions, type LedgerCard, type LedgerCharge, type LedgerRead, type LedgerUser, type SpendSourceOptions } from "../spend-source/index.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";

/**
 * Mercury: an EXPERIMENTAL SpendSource adapter (spend-source/index.ts holds every rule). It reads cards, users and card
 * transactions with the Mercury API (GET /api/v1/cards, /users and /transactions) and maps them onto the normalized
 * ledger. It was built from Mercury's API reference and tested against fixtures only: no real Mercury account has read
 * through it yet (docs/connectors.md, "Experimental: needs testers").
 *
 * What the reference documents, and what it leaves open (each open point is listed in docs/connectors.md):
 * - Card purchases are the kinds creditCardTransaction and debitCardTransaction; card refunds and credits are taken to be
 *   creditCardCredit and debitCardCredit (the reference names the kinds but does not describe them).
 * - The sign of Transaction.amount is not documented. The kind decides usage or refund; the amount is used unsigned, and
 *   `mercury_read` counts card rows whose sign is not the guess (debits negative) as `sign_unexpected`.
 * - MCC: merchant.categoryCode. Cardholder: the card's userId, named by GET /users.
 * - No declined attempts are listed, so there are none.
 */
const SOURCE = "mercury";
/** Mercury hosts by auth.environment. A sandbox token works only on the sandbox host. */
const HOSTS = { production: "https://api.mercury.com/api/v1", sandbox: "https://api-sandbox.mercury.com/api/v1" } as const;
/** Every list endpoint allows up to 1000 a page. */
const PAGE_SIZE = 1000;
const MAX_PAGES = 100;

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

/** Card purchases, and card refunds and credits (taken to be, from the kind names). Every other kind is not card spend. */
const CARD_USAGE = new Set(["creditCardTransaction", "debitCardTransaction"]);
const CARD_REFUND = new Set(["creditCardCredit", "debitCardCredit"]);
/** Statuses that never become a charge: not posted yet, or never settled. */
const NOT_SETTLED = new Set(["pending", "cancelled", "failed", "reversed", "blocked"]);
/** Card statuses that are gone for good (not listed with the cards). */
const CLOSED = new Set(["cancelled", "expired", "singleUseConsumed"]);

/** Dollars (a number, as Mercury sends money) to whole cents, unsigned; the value as given when it is not a number (counted as unreadable). */
const unsignedCents = (v: unknown): unknown => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.abs(v) * 100) : v);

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
 * A Mercury transaction on the ledger. A posted card purchase is usage and a posted card credit is a refund; pending,
 * failed, cancelled, reversed and blocked transactions are skipped, as is every kind that is not a card purchase or
 * credit (ACH, wires, transfers, fees). The amount is the unsigned USD cents (the ledger signs a refund). The posted day
 * is the UTC day of postedAt.
 */
export function ledgerCharge(t: MercuryTransaction): LedgerCharge {
  const posted = !!t.postedAt && !NOT_SETTLED.has(t.status ?? "");
  const kind = !posted ? null : CARD_USAGE.has(t.kind ?? "") ? "usage" : CARD_REFUND.has(t.kind ?? "") ? "refund" : null;
  return {
    id: t.id,
    kind,
    date: t.postedAt?.slice(0, 10) ?? null,
    usd: t.amount == null ? null : { cents: unsignedCents(t.amount) },
    descriptor: t.bankDescription || t.counterpartyName || "(unknown merchant)",
    merchantName: t.counterpartyName ?? "",
    mcc: t.merchant?.categoryCode ?? null,
    cardId: t.cardId ?? t.details?.creditCardInfo?.id ?? t.details?.debitCardInfo?.id ?? null,
  };
}

/** A card row whose sign is not the guess (purchases negative, credits positive): what testers are asked to report. */
const signUnexpected = (t: MercuryTransaction) => typeof t.amount === "number" && ((CARD_USAGE.has(t.kind ?? "") && t.amount > 0) || (CARD_REFUND.has(t.kind ?? "") && t.amount < 0));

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
function pages<T>(client: VendorClient, path: string, field: string, query: Record<string, string>): Promise<T[]> {
  return client.pages<T, string>(path, async (cursor) => {
    const q = new URLSearchParams({ ...query, limit: String(PAGE_SIZE), ...(cursor ? { start_after: cursor } : {}) });
    const body = await client.get(`${path}?${q}`, { path });
    const items = listField<T>(body, field, SOURCE, path);
    const page = (body as { page?: unknown }).page;
    if (page != null && typeof page !== "object") throw unexpectedShape(SOURCE, path);
    const next = (page as { nextPage?: unknown } | null)?.nextPage;
    return { items, next: typeof next === "string" && next && items.length ? next : null };
  });
}

/**
 * Every Mercury user, to name cardholders. A 403 (a token that cannot read users) is logged (`mercury_users_unreadable`)
 * and read as none: holders then come from card_owners only. Any other error fails the read.
 */
async function readUsers(ctx: CollectContext<MercuryOptions>, client: VendorClient): Promise<MercuryUser[]> {
  const started = Date.now();
  try {
    return await pages<MercuryUser>(client, "/users", "users", {});
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 403) throw e;
    ctx.log({ event: "mercury_users_unreadable", status: e.status, reason: "token cannot read users; cardholders come from card_owners only", ms: Date.now() - started });
    return [];
  }
}

/**
 * The vendor read: cards, users, and every transaction posted on or after the window start. No rule applies here. An
 * auth or API error fails the read (ApiError: source, path and status only); nothing is stored.
 */
async function fetchMercury(ctx: CollectContext<MercuryOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const token = ctx.secrets.token_env?.trim();
  if (!token) throw new ConnectorError(`mercury: env var ${ctx.options.auth.token_env} is empty`);
  const client = vendorClient({ source: SOURCE, base: HOSTS[ctx.options.auth.environment], headers: { ...bearer(token), Accept: "application/json" }, fetchImpl: ctx.fetchImpl, log: ctx.log, maxPages: MAX_PAGES });
  const cards = await pages<MercuryCard>(client, "/cards", "cards", {});
  const users = await readUsers(ctx, client);
  const txs = await pages<MercuryTransaction>(client, "/transactions", "transactions", { postedStart: ctx.window.from });
  const dayOf = (t: MercuryTransaction) => (t.postedAt ?? t.createdAt)?.slice(0, 10) ?? null;
  const records = [
    ...entityRecords(MERCURY_KINDS.card, cards, (c) => c.id),
    ...entityRecords(MERCURY_KINDS.user, users, (u) => u.userId),
    ...entityRecords(MERCURY_KINDS.transaction, txs, (t) => t.id, dayOf),
  ];
  const card = txs.filter((t) => CARD_USAGE.has(t.kind ?? "") || CARD_REFUND.has(t.kind ?? ""));
  ctx.log({ event: "mercury_read", from: ctx.window.from, to: ctx.window.to, environment: ctx.options.auth.environment, cards: cards.length, users: users.length, transactions: txs.length, card_transactions: card.length, pending: txs.filter((t) => !t.postedAt || t.status === "pending").length, sign_unexpected: card.filter(signUnexpected).length, ms: Date.now() - started });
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
    // Card charges post a few days after the swipe (pending -> posted), as on Brex.
    lookback: { days: 10 },
    experimental: "the Mercury spend source is experimental and needs testers: no real Mercury account has been read through it yet (docs/connectors.md)",
  },
  options: optionsSchema,
  fetch: fetchMercury,
  normalize: normalizeMercury,
});
