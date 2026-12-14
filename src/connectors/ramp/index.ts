import { envName, object } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { ApiError, listField } from "../../http.ts";
import { addDays } from "../../time.ts";
import { bearer, oauthToken, vendorClient, type VendorClient } from "../client.ts";
import { entityRecords, payloads } from "../raw.ts";
import { spendSource, spendSourceOptions, type LedgerCard, type LedgerCharge, type LedgerDecline, type LedgerRead, type LedgerUser, type SpendSourceOptions } from "../spend-source/index.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";

/**
 * Ramp: a SpendSource adapter (spend-source/index.ts holds the card rules, reviewed and personal-looking charges, the
 * cash-basis facts, card rows and declines). This file holds only what is Ramp: the API read and the map of Ramp
 * transactions, cards and users onto the normalized ledger.
 *
 * EXPERIMENTAL: built from Ramp's OpenAPI schema (docs.ramp.com/openapi/developer-api.json) and tested against fixtures in
 * its shape only. No live Ramp account has run it yet (docs/connectors.md, "Experimental: needs testers"); `collect` logs
 * one `connector_experimental` line at start when it is enabled (describe.experimental).
 *
 *   POST {base}/developer/v1/token             client credentials (HTTP Basic) -> access token
 *   GET  {base}/developer/v1/transactions      settled, pending and declined card transactions (state=ALL), paged by page.next
 *   GET  {base}/developer/v1/cards/physical    physical cards (last four, display name, holder)
 *   GET  {base}/developer/v1/cards/virtual     virtual cards (holder only)
 *   GET  {base}/developer/v1/users             users, to name cardholders
 */
const SOURCE = "ramp";
const MAX_PAGES = 100;
/** The production API. The sandbox is https://demo-api.ramp.com. */
const PRODUCTION = "https://api.ramp.com";
const HOSTS = new Set(["api.ramp.com", "demo-api.ramp.com"]);
const SCOPES = ["transactions:read", "cards:read", "users:read"];
/**
 * Days before the window that transactions are asked for. Ramp filters on the swipe (`user_transaction_time`), not the
 * settlement: a swipe up to this many days before the window that settles inside it is still read (the raw store drops
 * stored transactions of the covered days that a read lacks).
 */
const SWIPE_TO_SETTLE_DAYS = 30;
/** Transaction states that are settled: the charge counts on its settlement day (the cash basis). */
const SETTLED = new Set(["CLEARED", "COMPLETION"]);

/** The common spend source options, card_owners keyed by last four or Ramp user id (a UUID), and the app's credentials. */
export interface RampOptions extends SpendSourceOptions {
  auth: { client_id_env: string; client_secret_env: string; base_url_env: string };
}

const optionsSchema = spendSourceOptions(
  /^(\d{4}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
  object({ client_id_env: envName("RAMP_CLIENT_ID"), client_secret_env: envName("RAMP_CLIENT_SECRET"), base_url_env: envName("RAMP_BASE_URL") }),
);

/** ApiSignedAmount: integer minor units (cents for USD), negative for refunds and credits. */
interface SignedAmount {
  currency?: string | null;
  value?: number | null;
}

/** Transaction from GET /developer/v1/transactions (Ramp OpenAPI), the fields read. */
export interface RampTransaction {
  id: string;
  state?: string | null;
  /** What settled to the business entity, in its settlement currency. Null when Ramp has no valid settlement currency. */
  entity_amount?: SignedAmount | null;
  card_id?: string | null;
  card_holder?: { user_id?: string | null; first_name?: string | null; last_name?: string | null } | null;
  merchant_name?: string | null;
  merchant_descriptor?: string | null;
  merchant_category_code?: string | null;
  user_transaction_time?: string | null;
  settlement_date?: string | null;
  accounting_date?: string | null;
  decline_details?: { declined_amount?: SignedAmount | null; reason?: string | null } | null;
}

/** PhysicalCard from GET /developer/v1/cards/physical, or VirtualCard from GET /developer/v1/cards/virtual. */
export interface RampCard {
  id: string;
  display_name?: string | null;
  last_four?: string | null;
  /** Physical cards. */
  cardholder_id?: string | null;
  /** Virtual cards. */
  user_id?: string | null;
  /** Physical cards: ACTIVE, CHIP_LOCKED, SUSPENDED, TERMINATED or UNACTIVATED. */
  state?: string | null;
}

/** User from GET /developer/v1/users. */
export interface RampUser {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
}

/** Raw record kinds (raw store): transactions by id on their settlement day (else the swipe's), cards and users by id. */
export const RAMP_KINDS = { transaction: "ramp.transaction", card: "ramp.card", user: "ramp.user" } as const;

const isUsd = (m: SignedAmount | null | undefined) => (m?.currency ?? "").trim().toUpperCase() === "USD";
const day = (s: string | null | undefined) => s?.slice(0, 10) || null;
const fullName = (p: { first_name?: string | null; last_name?: string | null }) => [p.first_name, p.last_name].filter(Boolean).join(" ");

/** The settlement day of a settled transaction (else its accounting day); null when it has not settled. */
export function postedDay(t: RampTransaction): string | null {
  return t.state && SETTLED.has(t.state) ? (day(t.settlement_date) ?? day(t.accounting_date)) : null;
}

/**
 * A Ramp transaction on the ledger. Only settled ones are charges: a negative amount is a refund or credit, anything else
 * a purchase (usage). The amount is what settled to the entity when that is USD, else none (counted, never stored as
 * dollars). Pending and declined transactions are not charges.
 */
export function ledgerCharge(t: RampTransaction): LedgerCharge {
  const date = postedDay(t);
  const value = t.entity_amount?.value;
  return {
    id: t.id,
    kind: date ? (typeof value === "number" && value < 0 ? "refund" : "usage") : null,
    date,
    usd: t.entity_amount && isUsd(t.entity_amount) ? { cents: t.entity_amount.value } : null,
    descriptor: t.merchant_descriptor || t.merchant_name || "(unknown merchant)",
    merchantName: t.merchant_name ?? "",
    mcc: t.merchant_category_code || null,
    cardId: t.card_id ?? null,
  };
}

/** A Ramp card on the ledger. Virtual cards have no name or last four in Ramp's list: their id names them. Limits live on Ramp funds, not read. */
export function ledgerCard(c: RampCard): LedgerCard {
  return {
    id: c.id,
    ruleName: c.display_name || c.last_four || c.id,
    displayName: c.display_name || (c.last_four ? `card ending ${c.last_four}` : c.id),
    last4: c.last_four || null,
    userId: c.cardholder_id ?? c.user_id ?? null,
    active: c.state !== "TERMINATED",
    limitCents: null,
    availableCents: null,
    period: null,
    currency: "USD",
  };
}

export const ledgerUser = (u: RampUser): LedgerUser => ({ id: u.id, name: fullName(u) });

/** Ramp decline reasons (decline_details.reason), in plain words. */
const DECLINE_REASONS: Record<string, string> = {
  AUTHORIZER_CARD_LIMIT: "card limit reached",
  AUTHORIZER_USER_LIMIT: "user limit reached",
  AUTHORIZER_BUSINESS_LIMIT: "business limit reached",
  AUTHORIZER_TRANSACTION_AMOUNT_LIMIT: "over the card's per-purchase limit",
  AUTHORIZER_CARD_SUSPENDED: "card suspended",
  AUTHORIZER_FRAUD: "flagged as possible fraud",
  INSUFFICIENT_FUNDS: "insufficient funds",
  CARD_EXPIRED: "card expired",
  CARD_TERMINATED: "card terminated",
};

/** A decline reason in plain words: known codes from the table, others lower-cased without the AUTHORIZER_ prefix; OTHER says nothing. */
export function declineReason(code: string | null | undefined): string | null {
  if (!code || code === "OTHER" || code === "AUTHORIZER") return null;
  return DECLINE_REASONS[code] ?? code.replace(/^AUTHORIZER_/, "").toLowerCase().replace(/_/g, " ");
}

/**
 * A declined Ramp transaction on the ledger. The amount tried is the declined amount when it is USD, else the entity
 * amount when that is; else unknown (the decline alerts as CRITICAL). A USD value that is not whole cents or is negative
 * is passed on as it is, for spend-source attemptedAmount to count as unreadable.
 */
export function ledgerDecline(t: RampTransaction): LedgerDecline {
  const tried = [t.decline_details?.declined_amount, t.entity_amount].find((m) => m?.value != null && isUsd(m));
  return {
    id: t.id,
    descriptor: t.merchant_descriptor || t.merchant_name || "(unknown merchant)",
    mcc: t.merchant_category_code || null,
    attemptedUsdCents: tried?.value ?? null,
    reason: declineReason(t.decline_details?.reason),
    cardId: t.card_id ?? null,
    seenAt: t.user_transaction_time ?? 0,
  };
}

/**
 * Stored Ramp records -> the normalized ledger. Cardholders come from /users, and from the transactions themselves
 * (card_holder) for anyone /users does not list; a card a transaction names that no card list has is added unlisted
 * (inactive, so it is not shown with the cards) with the transaction's holder.
 */
function normalizeRamp(records: RawRecord[]): LedgerRead {
  const txs = payloads<RampTransaction>(records, RAMP_KINDS.transaction);
  const cards = payloads<RampCard>(records, RAMP_KINDS.card).map(ledgerCard);
  const users = payloads<RampUser>(records, RAMP_KINDS.user).map(ledgerUser);
  const userIds = new Set(users.map((u) => u.id));
  const cardIds = new Set(cards.map((c) => c.id));
  for (const t of txs) {
    const holder = t.card_holder?.user_id;
    if (holder && !userIds.has(holder)) {
      userIds.add(holder);
      users.push({ id: holder, name: fullName(t.card_holder!) });
    }
    if (t.card_id && !cardIds.has(t.card_id)) {
      cardIds.add(t.card_id);
      cards.push({ ...ledgerCard({ id: t.card_id, user_id: holder ?? null }), active: false });
    }
  }
  return {
    cards,
    users,
    charges: txs.filter((t) => t.state !== "DECLINED").map(ledgerCharge),
    declines: txs.filter((t) => t.state === "DECLINED").map(ledgerDecline),
  };
}

/** The API base: RAMP_BASE_URL when set (https on a Ramp API host only, so the credentials never go elsewhere), else production. */
function baseUrl(ctx: CollectContext<RampOptions>): string {
  const v = ctx.secrets.base_url_env;
  if (!v) return PRODUCTION;
  let u: URL | null = null;
  try {
    u = new URL(v);
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "https:" || !HOSTS.has(u.host) || (u.pathname !== "/" && u.pathname !== "") || u.search || u.username || u.password) {
    throw new ConnectorError(`ramp: ${ctx.options.auth.base_url_env} must be https://api.ramp.com or https://demo-api.ramp.com`);
  }
  return u.origin;
}

/** A Ramp API session: one token per read; a 401 (the token expired mid-read) gets a new token once, then fails. */
async function session(ctx: CollectContext<RampOptions>, base: string) {
  const id = ctx.secrets.client_id_env ?? "";
  if (id.includes(":")) throw new ConnectorError("ramp: the client id holds a ':' (it cannot go in HTTP Basic auth)");
  const basic = `Basic ${Buffer.from(`${id}:${ctx.secrets.client_secret_env ?? ""}`).toString("base64")}`;
  const token = () => oauthToken({ source: SOURCE, url: `${base}/developer/v1/token`, path: "/developer/v1/token", headers: { Authorization: basic }, form: { grant_type: "client_credentials", scope: SCOPES.join(" ") }, fetchImpl: ctx.fetchImpl, log: ctx.log });
  const clientWith = (t: string): VendorClient => vendorClient({ source: SOURCE, base, headers: bearer(t), fetchImpl: ctx.fetchImpl, log: ctx.log, maxPages: MAX_PAGES });
  let client = clientWith(await token());
  let refreshed = false;
  const get = async (path: string): Promise<unknown> => {
    try {
      return await client.get(path);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401 || refreshed) throw e;
      refreshed = true;
      ctx.log({ event: "ramp_token_refreshed", status: e.status, path: e.path });
      client = clientWith(await token());
      return client.get(path);
    }
  };
  /** Every page of a list: `page.next` is the next page's full URL, followed only on the same API host. */
  const list = <T>(path: string, query: Record<string, string>): Promise<T[]> =>
    client.pages<T, string>(path, async (cursor) => {
      if (cursor && !URL.canParse(cursor)) throw new ConnectorError(`ramp: a next page that is not a URL (${path}) was not followed`);
      if (cursor && new URL(cursor).origin !== base) throw new ConnectorError(`ramp: a next page outside ${base} (${path}) was not followed`);
      const body = await get(cursor ?? `${path}?${new URLSearchParams({ page_size: "100", ...query })}`);
      const items = listField<T>(body, "data", SOURCE, path);
      const next = (body as { page?: { next?: unknown } | null }).page?.next;
      return { items, next: typeof next === "string" && next ? next : null };
    });
  return { list };
}

/** The vendor read: cards, users and every card transaction swiped since SWIPE_TO_SETTLE_DAYS before the window. No rule applies here. */
async function fetchRamp(ctx: CollectContext<RampOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const base = baseUrl(ctx);
  const s = await session(ctx, base);
  const physical = await s.list<RampCard>("/developer/v1/cards/physical", {});
  const virtual = await s.list<RampCard>("/developer/v1/cards/virtual", {});
  const users = await s.list<RampUser>("/developer/v1/users", {});
  const declines = ctx.options.declines !== false;
  if (!declines) ctx.log({ event: "ramp_declines_skipped", reason: "declines: false" });
  // Without state, Ramp lists every state but DECLINED; ALL adds the declines.
  const txs = await s.list<RampTransaction>("/developer/v1/transactions", { from_date: `${addDays(ctx.window.from, -SWIPE_TO_SETTLE_DAYS)}T00:00:00Z`, ...(declines ? { state: "ALL" } : {}) });
  const cards = [...physical, ...virtual];
  const records = [
    ...entityRecords(RAMP_KINDS.card, cards, (c) => c.id),
    ...entityRecords(RAMP_KINDS.user, users, (u) => u.id),
    ...entityRecords(RAMP_KINDS.transaction, txs, (t) => t.id, (t) => postedDay(t) ?? day(t.user_transaction_time)),
  ];
  ctx.log({ event: "ramp_read", from: ctx.window.from, to: ctx.window.to, base: new URL(base).host, cards: cards.length, users: users.length, transactions: txs.length, declined: txs.filter((t) => t.state === "DECLINED").length, ms: Date.now() - started });
  return { records, complete: [RAMP_KINDS.transaction], unreadable: 0 };
}

export const ramp: Connector<RampOptions> = spendSource<RampOptions>({
  describe: {
    type: "ramp",
    vendor: "ramp",
    name: "Ramp (experimental)",
    defaultCategory: "payments-billing",
    costType: "card",
    kinds: ["sku", "other"],
    credentials: [
      { option: "client_id_env", what: "Client ID of a Ramp developer app (client credentials grant)", scope: "transactions:read, cards:read, users:read", readOnly: true, required: true },
      { option: "client_secret_env", what: "Its client secret", scope: "same app", readOnly: true, required: true },
      { option: "base_url_env", what: "API base URL: https://demo-api.ramp.com for the sandbox (default https://api.ramp.com)", scope: "not a secret", readOnly: true, required: false },
    ],
    everyHours: 1,
    settleDays: 3,
    rereadDays: 10,
    // Card charges settle days after the swipe (pending -> cleared).
    lookback: { days: 10 },
    experimental: "the Ramp spend source is experimental and needs testers: no real Ramp account has been read through it yet (docs/connectors.md)",
  },
  options: optionsSchema,
  fetch: fetchRamp,
  normalize: normalizeRamp,
});
