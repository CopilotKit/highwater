import { envName, object } from "../../config/schema.ts";
import { ApiError, listField } from "../../http.ts";
import { bearer, fieldCursor, vendorClient } from "../client.ts";
import { parseCents } from "../money.ts";
import { entityRecords, payloads } from "../raw.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";
import type { FetchLike, LogFn } from "../../types.ts";
import { cardInfo as ledgerCardInfo, spendSource, spendSourceOptions, toCards as ledgerCards, toLedgerFacts, type CardInfo, type LedgerCard, type LedgerCharge, type LedgerFacts, type LedgerRead, type LedgerUser, type SpendSourceOptions } from "../spend-source/index.ts";
import { historyCap } from "../history.ts";
import { addDays, daysBetween, isoDay } from "../../time.ts";

/**
 * Brex: the first SpendSource adapter (spend-source/index.ts holds the card rules, reviewed and personal-looking charges,
 * the cash-basis facts, card rows and declines). This file holds only what is Brex: the API read and the map of Brex
 * transactions, cards, users and declined expenses onto the normalized ledger.
 */
const API = "https://api.brex.com";
const SOURCE = "brex";
/** Pages of the card and user lists (100 a page), and the least any list may read. */
const MAX_PAGES = 100;
/**
 * Pages (100 rows each) per day a transactions or declines read spans. Brex takes no end date for card transactions
 * (posted_at_start only), so that read spans from the window start to today: its page cap is this times those days,
 * both ends included (daysBetween + 1), and at least MAX_PAGES, so a long backfill gets room in proportion instead of
 * failing at a fixed cap. Past the cap the read fails loudly
 * (`page_cap_hit`), never storing part of it.
 */
const PAGES_PER_DAY = 10;
const pagesFor = (from: string, to: string) => Math.max(MAX_PAGES, Math.ceil(PAGES_PER_DAY * (daysBetween(from, to) + 1)));

/** The common spend source options, card_owners keyed by last four or Brex user id ("cuuser_..."), and the token. */
export interface BrexOptions extends SpendSourceOptions {
  auth: { token_env: string };
}

const optionsSchema = spendSourceOptions(/^(\d{4}|cuuser_[A-Za-z0-9]+)$/, object({ token_env: envName("BREX_TOKEN") }));

interface Money {
  amount?: number | null;
  currency?: string | null;
}

/** CardTransaction from GET /v2/transactions/card/primary (Brex OpenAPI). */
export interface BrexTransaction {
  id: string;
  card_id?: string | null;
  description?: string;
  amount?: Money;
  initiated_at_date?: string;
  posted_at_date?: string;
  type?: string;
  merchant?: { raw_descriptor?: string; mcc?: string; country?: string } | null;
  usd_equivalent_amount?: Money | null;
  /** The card operation's reference (receipt matching, matchExpense). */
  card_transaction_operation_reference_id?: string | null;
}

/** Card from GET /v2/cards. */
export interface BrexCard {
  id: string;
  card_name?: string;
  last_four?: string;
  status?: string;
  owner?: { type?: string; user_id?: string | null } | null;
  spend_controls?: { spend_limit?: Money | null; spend_available?: Money | null; spend_duration?: string | null } | null;
}

/** User from GET /v2/users (users.readonly). */
export interface BrexUser {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
}

/** Expense from GET /v1/expenses (Brex Expenses API), as read for declines. */
export interface BrexExpense {
  id: string;
  purchased_at?: string | null;
  updated_at?: string;
  payment_status?: string | null;
  merchant?: { raw_descriptor?: string; mcc?: string } | null;
  /** What Brex billed: $0 on a decline. */
  billing_amount?: Money | null;
  usd_equivalent_amount?: Money | null;
  /** What the merchant tried to charge, in the card's currency (purchased) and the merchant's (original). */
  purchased_amount?: Money | null;
  original_amount?: Money | null;
  /** With expand[]=payment: the card it was tried on and, for a decline, why (e.g. EXCEEDED_BUDGET_LIMIT). */
  payment?: { paymentInstrument?: { type?: string | null; id?: string | null } | null; status_reason?: string | null } | null;
}

/**
 * A Brex Money's currency, trimmed and upper-cased. Null, missing or "" is USD, Brex's default (as for settled charges):
 * "" names no currency, so it is read as missing.
 */
export const brexCurrency = (m: Money | null | undefined): string => (m?.currency ?? "").trim().toUpperCase() || "USD";
const isUsd = (m: Money | null | undefined) => brexCurrency(m) === "USD";

/**
 * The one strict reader of a Brex Money as an attempted amount: its USD cents when it is in USD (brexCurrency) and its
 * amount is whole cents in the safe integer range (money.ts parseCents: not "1e3", a fraction or beyond 2^53 - 1) and not
 * negative (a merchant cannot try less than nothing). null otherwise: no USD amount, or one that cannot be read.
 */
export function parseBrexMoney(m: Money | null | undefined): number | null {
  if (m?.amount == null || !isUsd(m)) return null;
  const cents = parseCents(m.amount);
  return cents != null && cents >= 0 ? cents : null;
}

/**
 * The name card rules match (classify.ts `card`): the card's name, else its last four digits (an unnamed card), else
 * its id. Brex leaves card_name empty on unnamed cards; their last four is how people refer to them ("card 5858").
 */
export function cardKey(c: BrexCard): string {
  return c.card_name || c.last_four || c.id;
}

/** A Brex card on the ledger. */
export function ledgerCard(c: BrexCard): LedgerCard {
  return {
    id: c.id,
    ruleName: cardKey(c),
    displayName: c.card_name || (c.last_four ? `card ending ${c.last_four}` : c.id),
    last4: c.last_four ?? null,
    userId: c.owner?.user_id ?? null,
    active: c.status !== "TERMINATED",
    limitCents: c.spend_controls?.spend_limit?.amount,
    availableCents: c.spend_controls?.spend_available?.amount,
    period: c.spend_controls?.spend_duration ?? null,
    currency: c.spend_controls?.spend_limit?.currency ?? "USD",
  };
}

/** A Brex user on the ledger: first and last name. */
export const ledgerUser = (u: BrexUser): LedgerUser => ({ id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(" ") });

/**
 * A settled Brex card transaction on the ledger. PURCHASE is usage; REFUND and CHARGEBACK are refunds. The amount is the
 * USD equivalent Brex settled, else the amount when it is in USD, else none (a non-USD charge with no USD equivalent).
 */
export function ledgerCharge(t: BrexTransaction): LedgerCharge {
  const settled = t.usd_equivalent_amount?.amount != null ? t.usd_equivalent_amount : isUsd(t.amount) ? t.amount : null;
  return {
    id: t.id,
    kind: t.type === "PURCHASE" ? "usage" : t.type === "REFUND" || t.type === "CHARGEBACK" ? "refund" : null,
    date: t.posted_at_date?.slice(0, 10) ?? null,
    usd: settled ? { cents: settled.amount } : null,
    descriptor: t.merchant?.raw_descriptor || t.description || "(unknown merchant)",
    merchantName: t.description ?? "",
    mcc: t.merchant?.mcc ?? null,
    cardId: t.card_id ?? null,
  };
}

/** Each card's name, last four and holder (spend-source cardInfo over Brex cards and users). */
export const cardInfo = (cards: BrexCard[], users: BrexUser[], owners: Record<string, string> = {}): Map<string, CardInfo> => ledgerCardInfo(cards.map(ledgerCard), users.map(ledgerUser), owners);

/** Brex transactions -> charge facts and held charges (spend-source toLedgerFacts). */
export const toBrexFacts = (txs: BrexTransaction[], o: SpendSourceOptions, cards: Map<string, CardInfo>): LedgerFacts => toLedgerFacts(txs.map(ledgerCharge), o, cards);

/** Active Brex cards with their limits. */
export const toCards = (cards: BrexCard[]) => ledgerCards(cards.map(ledgerCard));

/** Every page of a list. A query value that is a list is sent once per item (`expand[]=a&expand[]=b`). */
function pages<T>(ctx: CollectContext<BrexOptions>, path: string, query: Record<string, string | string[]>, maxPages = MAX_PAGES): Promise<T[]> {
  const client = vendorClient({ source: SOURCE, base: API, headers: bearer(ctx.secrets.token_env), fetchImpl: ctx.fetchImpl, log: ctx.log, maxPages });
  return client.pages<T, string>(path, async (cursor) => {
    const params = Object.entries({ limit: "100", ...query, ...(cursor ? { cursor } : {}) }).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]));
    const q = new URLSearchParams(params);
    const res = await client.get(`${path}?${q}`);
    const items = listField<T>(res, "items", SOURCE, path);
    return { items, next: fieldCursor(res, "next_cursor") };
  });
}

/**
 * Declined card expenses purchased in the window (purchased_at_start and purchased_at_end), or null when not read. An API error here (403: a token without
 * expenses.card.readonly) is logged (`brex_declines_unreadable`, with the status) and read as not read: declines are a
 * side read, and the charges already read are still stored.
 */
async function readDeclines(ctx: CollectContext<BrexOptions>): Promise<BrexExpense[] | null> {
  if (ctx.options.declines === false) {
    ctx.log({ event: "brex_declines_skipped", reason: "declines: false" });
    return null;
  }
  const started = Date.now();
  // The window end keeps a backfill chunk from reading on to today.
  const query = { "expense_type[]": "CARD", "payment_status[]": "DECLINED", "expand[]": ["merchant", "payment"], purchased_at_start: `${ctx.window.from}T00:00:00`, purchased_at_end: `${ctx.window.to}T23:59:59.999` };
  try {
    const expenses = await pages<BrexExpense>(ctx, "/v1/expenses", query, pagesFor(ctx.window.from, ctx.window.to));
    ctx.log({ event: "brex_declines_read", from: ctx.window.from, to: ctx.window.to, expenses: expenses.length, ms: Date.now() - started });
    return expenses;
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const reason = e.status === 403 ? "token lacks expenses.card.readonly; card declines are not read" : e.message;
    ctx.log({ event: "brex_declines_unreadable", status: e.status, reason, ms: Date.now() - started });
    return null;
  }
}

/**
 * Every Brex user, to name cardholders. An API error (403: a token without users.readonly) is logged
 * (`brex_users_unreadable`) and read as none: holders then come from `card_owners` only.
 */
async function readUsers(ctx: CollectContext<BrexOptions>): Promise<BrexUser[]> {
  const started = Date.now();
  try {
    const users = await pages<BrexUser>(ctx, "/v2/users", {});
    ctx.log({ event: "brex_users_read", users: users.length, ms: Date.now() - started });
    return users;
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const reason = e.status === 403 ? "token lacks users.readonly; cardholders come from card_owners only" : e.message;
    ctx.log({ event: "brex_users_unreadable", status: e.status, reason, ms: Date.now() - started });
    return [];
  }
}

/** Raw record kinds (raw store): transactions by id on their posted day, declined expenses by id, cards and users by id. */
export const BREX_KINDS = { transaction: "brex.transaction", expense: "brex.expense", card: "brex.card", user: "brex.user" } as const;

/** One read of cards, users and card transactions from `from` to today, shared by the ranges of a collect (readCache). */
interface BrexShared {
  from: string;
  cards: BrexCard[];
  users: BrexUser[];
  txs: BrexTransaction[];
}

const txDay = (t: BrexTransaction) => t.posted_at_date?.slice(0, 10) ?? t.initiated_at_date?.slice(0, 10) ?? null;

/**
 * Cards, users and card transactions posted from the window start to today. Brex takes no end date here, so the
 * collect's ranges of one read (oldest first, CollectContext.readCache) share the first range's read instead of each
 * reading on to today again.
 */
async function readShared(ctx: CollectContext<BrexOptions>): Promise<BrexShared> {
  const key = `brex.read\u0000${ctx.id}\u0000${ctx.now.getTime()}`;
  const held = ctx.readCache?.get(key) as BrexShared | undefined;
  if (held && held.from <= ctx.window.from) return held;
  const cards = await pages<BrexCard>(ctx, "/v2/cards", {});
  const users = await readUsers(ctx);
  // Brex rejects a zone suffix on posted_at_start (HTTP 400); a bare date-time is accepted.
  const txs = await pages<BrexTransaction>(ctx, "/v2/transactions/card/primary", { posted_at_start: `${ctx.window.from}T00:00:00` }, pagesFor(ctx.window.from, isoDay(ctx.now)));
  const read = { from: ctx.window.from, cards, users, txs };
  ctx.readCache?.set(key, read);
  return read;
}

/**
 * The vendor read: cards, users, settled card transactions posted in the window, and declined expenses purchased in it.
 * Transactions after a backfill chunk's end are left to the range that holds them (one with no day is kept). No rule applies here.
 */
async function fetchBrex(ctx: CollectContext<BrexOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const { cards, users, txs: read } = await readShared(ctx);
  // A range that ends before yesterday (a backfill chunk) leaves later days to the range that holds them; the last range
  // keeps everything read, as Brex dates a posting in UTC.
  const upTo = ctx.window.to < addDays(isoDay(ctx.now), -1) ? ctx.window.to : null;
  const txs = read.filter((t) => {
    const d = txDay(t);
    return d == null || (d >= ctx.window.from && (upTo == null || d <= upTo));
  });
  const expenses = await readDeclines(ctx);
  const records = [
    ...entityRecords(BREX_KINDS.card, cards, (c) => c.id),
    ...entityRecords(BREX_KINDS.user, users, (u) => u.id),
    ...entityRecords(BREX_KINDS.transaction, txs, (t) => t.id, txDay),
    ...entityRecords(BREX_KINDS.expense, expenses ?? [], (e) => e.id, (e) => (e.purchased_at ?? e.updated_at)?.slice(0, 10) ?? null),
  ];
  const complete: string[] = [BREX_KINDS.transaction, ...(expenses ? [BREX_KINDS.expense] : [])];
  ctx.log({ event: "brex_read", from: ctx.window.from, to: ctx.window.to, cards: cards.length, users: users.length, transactions: txs.length, declined_expenses: expenses?.length ?? null, ms: Date.now() - started });
  return { records, complete, unreadable: 0 };
}

/**
 * What the merchant tried to charge on a declined expense, in USD cents. Brex bills nothing on a decline (billing and USD
 * equivalent are $0), so neither of those is what was tried. Each amount is read by parseBrexMoney.
 * - The purchased amount, when it reads and is not $0.00.
 * - A $0.00 purchased amount when there is no original amount, or the original amount is 0 in any currency: a card
 *   check (evaluate.ts isZeroDecline). A non-zero original amount (any currency, readable or not) says more was tried,
 *   so the decline is not a card check: the rules below then apply.
 * - Else the merchant's original amount, when it reads and is not $0.00: it can raise a decline's level, never silence
 *   it. So a non-USD or unreadable purchase falls back to a usable original amount, and is never a card check.
 * - Else unknown: the decline alerts as CRITICAL. A USD amount that is there but does not read is passed on as it is,
 *   so spend-source attemptedAmount counts and logs it as unreadable; else null (no usable USD amount: none given, or
 *   only a $0.00 original amount, which cannot be a card check).
 */
export function attemptedCents(e: BrexExpense): unknown {
  const purchased = parseBrexMoney(e.purchased_amount);
  if (purchased != null && (purchased > 0 || e.original_amount?.amount == null || parseCents(e.original_amount.amount) === 0)) return purchased;
  const original = parseBrexMoney(e.original_amount);
  if (original != null && original > 0) return original;
  return [e.purchased_amount, e.original_amount].find((m) => m?.amount != null && isUsd(m) && parseBrexMoney(m) == null)?.amount ?? null;
}

/** Brex decline reasons (payment.status_reason) seen on real declines, in plain words. */
const DECLINE_REASONS: Record<string, string> = {
  EXCEEDED_BUDGET_LIMIT: "card budget limit reached",
  CARD_SUSPENDED: "card suspended",
  INVALID_CVV: "wrong security code (CVV)",
};

/** A decline reason in plain words: known codes from the table, others lower-cased ("SOME_CODE" -> "some code"); OTHER says nothing. */
export function declineReason(code: string | null | undefined): string | null {
  if (!code || code === "OTHER") return null;
  return DECLINE_REASONS[code] ?? code.toLowerCase().replace(/_/g, " ");
}

/** A Brex id as the API spells them (letters, digits, "_" and "-"): anything else is never sent in a path. */
const BREX_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** One receipt of a Brex expense: its id and its download links (they expire after 15 minutes: never stored or logged). */
export interface BrexReceipt {
  id: string;
  uris: string[];
}

/** A card expense as read for a receipt (GET /v1/expenses with expand[]=payment and receipts.download_uris). */
export interface BrexReceiptExpense extends BrexExpense {
  card_transaction_reference_id?: string | null;
  /** The expense's page in the Brex dashboard (Expenses API ExpandableExpense.dashboard_url). */
  dashboard_url?: string | null;
  receipts?: { id?: unknown; download_uris?: unknown }[] | null;
}

/**
 * How a stored card transaction was matched to its Brex expense. Brex gives no id that links them today: the settled
 * transaction (GET /v2/transactions/card/primary) carries no `expense_id`, and a settled card expense's
 * `card_transaction_reference_id` is null (read Dec 21 2026). So:
 * - "reference": the expense's card_transaction_reference_id is the transaction's id or operation reference id (exact;
 *   used first, should Brex fill it).
 * - "card_amount": same posted day (the list's payment_posted_at filter), same card and same amount.
 * - "amount_merchant": same posted day, same amount and same merchant descriptor (no card on the expense).
 */
export type ReceiptMatch = "reference" | "card_amount" | "amount_merchant";

/** An amount as "cents CUR", for matching only. */
const moneyKey = (m: Money | null | undefined) => (m?.amount == null ? null : `${m.amount} ${brexCurrency(m)}`);

/** The expenses (posted the transaction's day) that are this card transaction, best rule first; none: no match. */
export function matchExpense(t: BrexTransaction, expenses: readonly BrexReceiptExpense[]): { how: ReceiptMatch; expenses: BrexReceiptExpense[] } | null {
  const refs = [t.id, t.card_transaction_operation_reference_id].filter((x): x is string => !!x);
  const exact = expenses.filter((e) => e.card_transaction_reference_id && refs.includes(e.card_transaction_reference_id));
  if (exact.length) return { how: "reference", expenses: exact };
  const mine = new Set([moneyKey(t.amount), moneyKey(t.usd_equivalent_amount)].filter((x): x is string => x != null));
  const sameAmount = expenses.filter((e) => [e.purchased_amount, e.billing_amount, e.original_amount, e.usd_equivalent_amount].some((m) => mine.has(moneyKey(m) ?? "")));
  const card = t.card_id ? sameAmount.filter((e) => e.payment?.paymentInstrument?.id === t.card_id) : [];
  if (card.length) return { how: "card_amount", expenses: card };
  const descriptor = t.merchant?.raw_descriptor?.trim().toLowerCase();
  const merchant = descriptor ? sameAmount.filter((e) => e.merchant?.raw_descriptor?.trim().toLowerCase() === descriptor) : [];
  return merchant.length ? { how: "amount_merchant", expenses: merchant } : null;
}

/** The receipts of matched expenses that came with a download link. */
export const receiptsOf = (expenses: readonly BrexReceiptExpense[]): BrexReceipt[] =>
  expenses.flatMap((e) =>
    (e.receipts ?? []).flatMap((r) => {
      const uris = Array.isArray(r?.download_uris) ? r.download_uris.filter((u): u is string => typeof u === "string" && u.startsWith("https://")) : [];
      return typeof r?.id === "string" && uris.length ? [{ id: r.id, uris }] : [];
    }),
  );

/**
 * The receipts of one stored Brex card transaction, read when someone asks for them (the dashboard's admin-only receipt
 * link): the CARD expenses whose payment posted on the transaction's posted day (GET /v1/expenses, expenses.card.readonly,
 * expand[]=payment, merchant and receipts.download_uris; read-only), matched by matchExpense. The links expire after 15
 * minutes, so the caller fetches one at once and never keeps or logs it. null: no expense matched.
 */
export async function transactionReceipts(token: string, t: BrexTransaction, fetchImpl: FetchLike, log?: LogFn): Promise<{ how: ReceiptMatch; expenses: number; receipts: BrexReceipt[] } | null> {
  const day = postedDay(t);
  if (!day) return null;
  const m = matchExpense(t, await cardExpensesPosted(token, day, ["receipts.download_uris"], fetchImpl, log));
  return m ? { how: m.how, expenses: m.expenses.length, receipts: receiptsOf(m.expenses) } : null;
}

/** A stored transaction's posted day, when it and its id are safe to send to Brex; else null. */
function postedDay(t: BrexTransaction): string | null {
  const day = t.posted_at_date?.slice(0, 10);
  return day && /^\d{4}-\d{2}-\d{2}$/.test(day) && BREX_ID.test(t.id) ? day : null;
}

/** The CARD expenses whose payment posted on `day` (GET /v1/expenses, expenses.card.readonly; read-only), with payment and merchant expanded, and `expand` too. */
async function cardExpensesPosted(token: string, day: string, expand: string[], fetchImpl: FetchLike, log?: LogFn): Promise<BrexReceiptExpense[]> {
  const client = vendorClient({ source: SOURCE, base: API, headers: bearer(token), fetchImpl, log, maxPages: MAX_PAGES });
  return client.pages<BrexReceiptExpense, string>("/v1/expenses", async (cursor) => {
    const q = new URLSearchParams([
      ["limit", "100"],
      ["expense_type[]", "CARD"],
      ["payment_posted_at_start", `${day}T00:00:00`],
      ["payment_posted_at_end", `${day}T23:59:59.999`],
      ["expand[]", "payment"],
      ["expand[]", "merchant"],
      ...expand.map((e) => ["expand[]", e]),
      ...(cursor ? [["cursor", cursor]] : []),
    ]);
    const res = await client.get(`/v1/expenses?${q}`, { path: "/v1/expenses" });
    return { items: listField<BrexReceiptExpense>(res, "items", SOURCE, "/v1/expenses"), next: fieldCursor(res, "next_cursor") };
  });
}

/** Whether a link is one to Brex's own dashboard: https on brex.com or a subdomain of it. */
export function isBrexDashboardUrl(u: unknown): u is string {
  if (typeof u !== "string") return false;
  try {
    const url = new URL(u);
    return url.protocol === "https:" && (url.hostname === "brex.com" || url.hostname.endsWith(".brex.com"));
  } catch {
    return false;
  }
}

/**
 * Each stored card transaction's page in the Brex dashboard: the `dashboard_url` Brex gives its expense (Expenses API,
 * "URL to view the expense in the Brex dashboard"), the expense found as for receipts (matchExpense: same posted day, card
 * and amount, or an exact reference id). One read per posted day. A transaction gets a link only when its match has
 * exactly one Brex dashboard link (isBrexDashboardUrl): none, or two that differ, gives none (never a wrong charge's page).
 * A day that cannot be read throws; the caller decides.
 */
export async function transactionDashboardUrls(token: string, txs: readonly BrexTransaction[], fetchImpl: FetchLike, log?: LogFn): Promise<Map<string, string>> {
  const byDay = new Map<string, BrexTransaction[]>();
  for (const t of txs) {
    const day = postedDay(t);
    if (day) byDay.set(day, [...(byDay.get(day) ?? []), t]);
  }
  const out = new Map<string, string>();
  for (const [day, list] of byDay) {
    const expenses = await cardExpensesPosted(token, day, [], fetchImpl, log);
    for (const t of list) {
      const urls = new Set((matchExpense(t, expenses)?.expenses ?? []).map((e) => e.dashboard_url).filter(isBrexDashboardUrl));
      if (urls.size === 1) out.set(t.id, [...urls][0]);
    }
  }
  return out;
}

/** Stored Brex records -> the normalized ledger. Only declined expenses are declines. */
function normalizeBrex(records: RawRecord[]): LedgerRead {
  return {
    cards: payloads<BrexCard>(records, BREX_KINDS.card).map(ledgerCard),
    users: payloads<BrexUser>(records, BREX_KINDS.user).map(ledgerUser),
    charges: payloads<BrexTransaction>(records, BREX_KINDS.transaction).map(ledgerCharge),
    declines: payloads<BrexExpense>(records, BREX_KINDS.expense)
      .filter((e) => e.payment_status === "DECLINED")
      .map((e) => {
        const card = e.payment?.paymentInstrument?.type === "CARD" ? (e.payment.paymentInstrument.id ?? null) : null;
        return { id: e.id, descriptor: e.merchant?.raw_descriptor || "(unknown merchant)", mcc: e.merchant?.mcc ?? null, attemptedUsdCents: attemptedCents(e), reason: declineReason(e.payment?.status_reason), cardId: card, seenAt: e.purchased_at ?? e.updated_at ?? 0 };
      }),
  };
}

export const brex: Connector<BrexOptions> = spendSource<BrexOptions>({
  describe: {
    type: "brex",
    vendor: "brex",
    name: "Brex",
    defaultCategory: "payments-billing",
    costType: "card",
    kinds: ["sku", "other"],
    credentials: [{ option: "token_env", what: "User token created by a Brex admin", scope: "cards.readonly, transactions.card.readonly, expenses.card.readonly (card declines; without it declines are not read), users.readonly (cardholder names; without it only card_owners names them)", readOnly: true, required: true }],
    everyHours: 1,
    settleDays: 3,
    rereadDays: 10,
    // https://developer.brex.com/openapi/transactions_api/ : posted_at_start only, no documented history limit.
    history: historyCap("Brex documents no history limit for card transactions"),
    // Card charges post up to ~10 days after the swipe (pending -> posted).
    lookback: { days: 10 },
    // 1: per-charge card rows (card_charge) for the "paying an account we can't see" check; stored history is rebuilt once.
    // 2: a decline's `attempted` (payment_event, migration 008): every stored decline is marked once, from the raw store.
    // 3: each card charge's line item and card id (card_charge.item, card_id: migration 011) for the By person card: stored history is rebuilt once.
    deriveVersion: 3,
  },
  options: optionsSchema,
  fetch: fetchBrex,
  normalize: normalizeBrex,
});
export type { CardInfo } from "../spend-source/index.ts";
