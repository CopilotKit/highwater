import { envName, number, object } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { ApiError, listField, unexpectedShape } from "../../http.ts";
import { addDays, daysBetween } from "../../time.ts";
import { bearer, oauthToken, vendorClient, type VendorClient } from "../client.ts";
import { entityRecords, payloads } from "../raw.ts";
import { spendSource, spendSourceOptions, type LedgerCard, type LedgerCharge, type LedgerDecline, type LedgerRead, type LedgerUser, type SpendSourceOptions } from "../spend-source/index.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";
import { historyCap } from "../history.ts";

/**
 * Ramp: a SpendSource adapter (spend-source/index.ts holds the card rules, reviewed and personal-looking charges, the
 * cash-basis facts, card rows and declines). This file holds only what is Ramp: the API read and the map of Ramp
 * transactions, cards and users onto the normalized ledger.
 *
 * EXPERIMENTAL: built from Ramp's OpenAPI schema (docs.ramp.com/openapi/developer-api.json) and tested against fixtures in
 * its shape only. No live Ramp account has run it yet (docs/connectors.md, "Experimental: needs testers"); `collect` logs
 * one `connector_experimental` line each time it reads Ramp (describe.experimental).
 *
 *   POST {base}/developer/v1/token             client credentials (HTTP Basic) -> access token
 *   GET  {base}/developer/v1/transactions      settled, pending and declined card transactions (state=ALL), paged by page.next
 *   GET  {base}/developer/v1/cards/physical    physical cards (last four, display name, holder): live, then terminated
 *   GET  {base}/developer/v1/cards/virtual     virtual cards (holder only): live, then terminated
 *   GET  {base}/developer/v1/users             users, to name cardholders
 */
const SOURCE = "ramp";
/** Pages of the card and user lists (100 a page). */
const MAX_PAGES = 100;
/**
 * Default pages (100 transactions each, declines included) per day the transactions read asks for: 1,000 a day. The
 * read's page cap is this times its days (the window plus SWIPE_TO_SETTLE_DAYS, so at least 310), so a long
 * backfill gets room in proportion. Past the cap the read fails loudly; `transaction_pages_per_day` raises it.
 */
const TRANSACTION_PAGES_PER_DAY = 10;
/** The production API. The sandbox is https://demo-api.ramp.com. */
const PRODUCTION = "https://api.ramp.com";
const HOSTS = new Set(["api.ramp.com", "demo-api.ramp.com"]);
const SCOPES = ["transactions:read", "cards:read", "users:read"];
/**
 * Days before the window that transactions are asked for. Ramp filters on the swipe (`user_transaction_time`), not the
 * settlement: a swipe up to this many days before the window that settles inside it is still read. A read is complete
 * only for the swipe days it asked for, so only unsettled transactions (stored on their swipe day) are removed when a
 * read lacks them; settled ones (stored on their settlement day) are never removed by a read (RAMP_KINDS).
 */
const SWIPE_TO_SETTLE_DAYS = 30;
/** Transaction states that are settled: the charge counts on its settlement day (the cash basis). */
const SETTLED = new Set(["CLEARED", "COMPLETION"]);
/** Every transaction state in Ramp's schema (`ALL` is a filter only). ramp_read counts any other as unknown. */
const STATES = new Set([...SETTLED, "DECLINED", "PENDING", "PENDING_INITIATION", "ERROR"]);

/** The common spend source options, card_owners keyed by last four or Ramp user id (a UUID), and the app's credentials. */
export interface RampOptions extends SpendSourceOptions {
  auth: { client_id_env: string; client_secret_env: string; base_url_env: string };
  /** The transactions read's page cap per day read (TRANSACTION_PAGES_PER_DAY when unset). */
  transaction_pages_per_day?: number;
}

const optionsSchema = object({
  ...spendSourceOptions(
    /^(\d{4}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
    object({ client_id_env: envName("RAMP_CLIENT_ID"), client_secret_env: envName("RAMP_CLIENT_SECRET"), base_url_env: envName("RAMP_BASE_URL") }),
  ).shape,
  transaction_pages_per_day: number({ default: TRANSACTION_PAGES_PER_DAY, min: 1 }),
});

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
  /** Physical cards: ACTIVE, CHIP_LOCKED, SUSPENDED, TERMINATED or UNACTIVATED. Virtual cards have none. */
  state?: string | null;
  /**
   * Set by this connector, not Ramp: the card came from a terminated-cards list (`include_terminated_only` or
   * `is_terminated`). A virtual card has no state, so this is how it reads as terminated.
   */
  listed_terminated?: boolean;
}

/** User from GET /developer/v1/users. */
export interface RampUser {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
}

/**
 * Raw record kinds (raw store), each by id. Settled transactions on their settlement day: never removed by a read, since a
 * read asks by swipe day and cannot prove a settlement day complete. Unsettled ones (pending, declined, other states) on
 * their swipe day: removed when a read of that day lacks them. Cards and users with no day.
 */
export const RAMP_KINDS = { settled: "ramp.settled", unsettled: "ramp.unsettled", card: "ramp.card", user: "ramp.user" } as const;

const isUsd = (m: SignedAmount | null | undefined) => (m?.currency ?? "").trim().toUpperCase() === "USD";
const day = (s: string | null | undefined) => s?.slice(0, 10) || null;
/**
 * The UTC day of a Ramp time, the basis of the read bounds (from_date and to_date end in Z), so a swipe is stored on a day
 * inside the window exactly when the read lists it. A time with no offset is taken as UTC; an unreadable one is null.
 */
const utcDay = (s: string | null | undefined): string | null => {
  if (!s || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return day(s);
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
};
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
    active: c.state !== "TERMINATED" && !c.listed_terminated,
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
 * The USD cents a declined transaction tried to move: the declined amount when it is USD, else the entity amount only
 * when it is USD and above zero (nothing settles on a decline, so an entity amount of 0 says nothing about the attempt and
 * must never make a real decline a $0.00 card check); else null (unknown: logged, and the decline alerts as CRITICAL).
 * Signed: a declined refund or credit is negative. A USD value that is not whole cents is passed on as it is.
 */
export function declinedCents(t: RampTransaction): unknown {
  const declined = t.decline_details?.declined_amount;
  if (declined?.value != null && isUsd(declined)) return declined.value;
  const entity = t.entity_amount;
  return entity && isUsd(entity) && typeof entity.value === "number" && entity.value > 0 ? entity.value : null;
}

/**
 * A declined refund or credit: money back to the business was declined, not a payment by it. A negative USD declined
 * amount; or, with no USD declined amount, a negative USD entity amount.
 */
export function isDeclinedRefund(t: RampTransaction): boolean {
  if (t.state !== "DECLINED") return false;
  const cents = declinedCents(t);
  if (typeof cents === "number") return cents < 0;
  const declined = t.decline_details?.declined_amount;
  const entity = t.entity_amount;
  return !(declined?.value != null && isUsd(declined)) && !!entity && isUsd(entity) && typeof entity.value === "number" && entity.value < 0;
}

/** A declined Ramp transaction on the ledger: the amount tried (declinedCents), why, the card, and when it was swiped. */
export function ledgerDecline(t: RampTransaction): LedgerDecline {
  return {
    id: t.id,
    descriptor: t.merchant_descriptor || t.merchant_name || "(unknown merchant)",
    mcc: t.merchant_category_code || null,
    attemptedUsdCents: declinedCents(t),
    reason: declineReason(t.decline_details?.reason),
    cardId: t.card_id ?? null,
    // fetchRamp stores no decline without a swipe time (ramp_decline_time_unknown), so 0 is never reached from the store.
    seenAt: t.user_transaction_time ?? 0,
  };
}

const isSettled = (t: RampTransaction) => Boolean(t.state && SETTLED.has(t.state));

/**
 * The raw store day of a transaction: a settled one's settlement day, any other's swipe day (its UTC day, utcDay). null: it cannot be dated (a
 * settled transaction with no settlement or accounting date, or another with no swipe time), so it is not stored and the
 * read counts it as unreadable.
 */
export const storedDay = (t: RampTransaction): string | null => (isSettled(t) ? postedDay(t) : utcDay(t.user_transaction_time));

/**
 * Stored Ramp records -> the normalized ledger. Cardholders come from /users, and from the transactions themselves
 * (card_holder) for anyone /users does not list; a card a transaction names that no card list has is added unlisted
 * (inactive, so it is not shown with the cards) with the transaction's holder. A transaction stored both unsettled and
 * settled (the read that settled it removed nothing) counts once, settled. A declined refund is not a decline.
 */
function normalizeRamp(records: RawRecord[]): LedgerRead {
  const byId = new Map<string, RampTransaction>();
  for (const t of [...payloads<RampTransaction>(records, RAMP_KINDS.unsettled), ...payloads<RampTransaction>(records, RAMP_KINDS.settled)]) byId.set(t.id, t);
  const txs = [...byId.values()];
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
    declines: txs.filter((t) => t.state === "DECLINED" && !isDeclinedRefund(t)).map(ledgerDecline),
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
  /**
   * Every page of a list: `page.next` is the next page's full URL, followed only on the same API host. Only `page.next:
   * null` ends a list (nextPage): a read that did not reach its end fails, so it never removes what is stored. `cap`: a
   * page cap other than MAX_PAGES, and the option that raises it, named in the error (page_cap_hit is logged too).
   */
  const list = <T>(path: string, query: Record<string, string>, cap?: { pages: number; option: string }): Promise<T[]> => {
    let pages = 0;
    return client.pages<T, string>(
      path,
      async (cursor) => {
        if (cursor && !URL.canParse(cursor)) throw new ConnectorError(`ramp: a next page that is not a URL (${path}) was not followed`);
        if (cursor && new URL(cursor).origin !== base) throw new ConnectorError(`ramp: a next page outside ${base} (${path}) was not followed`);
        const body = await get(cursor ?? `${path}?${new URLSearchParams({ page_size: "100", ...query })}`);
        const items = listField<T>(body, "data", SOURCE, path);
        const next = nextPage(body, path);
        if (cap && next && ++pages >= cap.pages) {
          ctx.log({ event: "page_cap_hit", source: SOURCE, what: path, pages: cap.pages, option: cap.option });
          throw new ConnectorError(`ramp: ${path} has more than ${cap.pages} pages; stopped so a partial read is not stored (raise ${cap.option} in the connector's options)`);
        }
        return { items, next };
      },
      cap ? cap.pages + 1 : undefined,
    );
  };
  return { list };
}

/** A list page's next page: its URL, or null at the explicit end (`page.next: null`). No `page`, no `next`, or a `next` that is not a non-empty string is a changed API. */
function nextPage(body: unknown, path: string): string | null {
  const page = (body as { page?: unknown }).page;
  if (!page || typeof page !== "object" || Array.isArray(page) || !("next" in page)) throw unexpectedShape(SOURCE, path);
  if (page.next === null) return null;
  if (typeof page.next === "string" && page.next) return page.next;
  throw unexpectedShape(SOURCE, path);
}

/**
 * The vendor read: cards (live and terminated), users, and every card transaction swiped from SWIPE_TO_SETTLE_DAYS before
 * the window through its last day. No rule applies here. A transaction that cannot be dated (storedDay) is not stored:
 * it is logged by id and counted as unreadable, so the read removes nothing. Declined refunds are stored and logged.
 */
async function fetchRamp(ctx: CollectContext<RampOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const base = baseUrl(ctx);
  const s = await session(ctx, base);
  // Ramp's card lists leave terminated cards out unless asked for them alone: a card terminated after a charge still names it.
  const physical = await s.list<RampCard>("/developer/v1/cards/physical", {});
  const physicalTerminated = await s.list<RampCard>("/developer/v1/cards/physical", { include_terminated_only: "true" });
  const virtual = await s.list<RampCard>("/developer/v1/cards/virtual", {});
  const virtualTerminated = await s.list<RampCard>("/developer/v1/cards/virtual", { is_terminated: "true" });
  const users = await s.list<RampUser>("/developer/v1/users", {});
  const declines = ctx.options.declines !== false;
  if (!declines) ctx.log({ event: "ramp_declines_skipped", reason: "declines: false" });
  // Without state, Ramp lists every state but DECLINED; ALL adds the declines. to_date is exclusive: swipes through window.to.
  const swiped = { from_date: `${addDays(ctx.window.from, -SWIPE_TO_SETTLE_DAYS)}T00:00:00Z`, to_date: `${addDays(ctx.window.to, 1)}T00:00:00Z` };
  // The page cap grows with the days asked for, so a long backfill or a busy account is not refused for its size.
  const days = daysBetween(ctx.window.from, ctx.window.to) + 1 + SWIPE_TO_SETTLE_DAYS;
  const pages = Math.ceil((ctx.options.transaction_pages_per_day ?? TRANSACTION_PAGES_PER_DAY) * days);
  const txs = await s.list<RampTransaction>("/developer/v1/transactions", { ...swiped, ...(declines ? { state: "ALL" } : {}) }, { pages, option: "transaction_pages_per_day" });
  const cards = new Map<string, RampCard>();
  for (const c of [...physical, ...virtual]) cards.set(c.id, c);
  for (const c of [...physicalTerminated, ...virtualTerminated]) cards.set(c.id, { ...c, listed_terminated: true });
  const undated = txs.filter((t) => !storedDay(t));
  const logIds = (event: string, ids: string[]) => {
    if (ids.length) ctx.log({ event, count: ids.length, ids });
  };
  logIds("ramp_settled_without_date", undated.filter(isSettled).map((t) => t.id));
  logIds("ramp_decline_time_unknown", undated.filter((t) => t.state === "DECLINED").map((t) => t.id));
  logIds("ramp_swipe_time_unknown", undated.filter((t) => !isSettled(t) && t.state !== "DECLINED").map((t) => t.id));
  const declinedRefunds = txs.filter(isDeclinedRefund).map((t) => t.id);
  logIds("ramp_declined_refunds", declinedRefunds);
  const dated = txs.filter((t) => storedDay(t));
  const records = [
    ...entityRecords(RAMP_KINDS.card, [...cards.values()], (c) => c.id),
    ...entityRecords(RAMP_KINDS.user, users, (u) => u.id),
    ...entityRecords(RAMP_KINDS.settled, dated.filter(isSettled), (t) => t.id, storedDay),
    ...entityRecords(RAMP_KINDS.unsettled, dated.filter((t) => !isSettled(t)), (t) => t.id, storedDay),
  ];
  const states: Record<string, number> = {};
  for (const t of txs) states[t.state ?? "(none)"] = (states[t.state ?? "(none)"] ?? 0) + 1;
  const unknownStates = txs.filter((t) => !t.state || !STATES.has(t.state)).length;
  ctx.log({ event: "ramp_read", from: ctx.window.from, to: ctx.window.to, base: new URL(base).host, cards: cards.size, terminated_cards: physicalTerminated.length + virtualTerminated.length, users: users.length, transactions: txs.length, declined: txs.filter((t) => t.state === "DECLINED").length, declined_refunds: declinedRefunds.length, states, unknown_states: unknownStates, unreadable: undated.length, ms: Date.now() - started });
  // Only unsettled transactions are complete for the days covered: their swipe days, all inside [from_date, to_date).
  return { records, complete: [RAMP_KINDS.unsettled], unreadable: undated.length };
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
    // https://docs.ramp.com/developer-api/v1/api/transactions : from_date/to_date, no documented history limit.
    history: historyCap("Ramp documents no history limit for transactions"),
    // Card charges settle days after the swipe (pending -> cleared).
    lookback: { days: 10 },
    // 1: each card charge's line item and card id (card_charge.item, card_id: migration 011) for the By person card: stored history is rebuilt once.
    deriveVersion: 1,
    experimental: "the Ramp spend source is experimental and needs testers: no real Ramp account has been read through it yet (docs/connectors.md)",
  },
  options: optionsSchema,
  fetch: fetchRamp,
  normalize: normalizeRamp,
});
