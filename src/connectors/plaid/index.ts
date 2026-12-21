import { createHash } from "node:crypto";
import { envName, object } from "../../config/schema.ts";
import { ConnectorError, errorFields } from "../../errors.ts";
import { ApiError, listField, unexpectedShape } from "../../http.ts";
import type { FetchLike } from "../../types.ts";
import { fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { entityRecords, payloads } from "../raw.ts";
import { spendSource, spendSourceOptions, type LedgerCard, type LedgerCharge, type LedgerRead, type SpendSourceOptions } from "../spend-source/index.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";
import { vendorHistory } from "../history.ts";

/**
 * Plaid: an EXPERIMENTAL SpendSource adapter (spend-source/index.ts holds every rule). It reads card transactions with
 * the Plaid Transactions API (POST /transactions/sync) for one or more Items (access tokens), and maps them onto the
 * normalized ledger. It was built from Plaid's documented response shape and tested against fixtures only: no real
 * Plaid account has read through it yet (docs/connectors.md, "Experimental: needs testers").
 *
 * What Plaid does not give, and what this adapter does instead:
 * - No MCC: every charge has mcc null, so MCC rules (exclude.mcc, personal.rules.mcc) match nothing. Use `match` rules.
 * - No cardholder: the card is the Plaid account. A holder comes only from card_owners, by the account's mask (its last
 *   2 to 4 characters) or its account id; else it is "unknown (card ••1234)".
 * - No declines: Plaid lists posted and pending transactions, never a declined attempt.
 */
const SOURCE = "plaid";
const SYNC = "/transactions/sync";
/** /transactions/sync returns at most 500 transactions a page. */
const PAGE_SIZE = 500;
/** 200 pages of 500: 100,000 transactions per Item, read from the start on every run. */
const MAX_PAGES = 200;

/** Plaid hosts by PLAID_ENV. ("development" was retired by Plaid in 2024.) */
const HOSTS: Record<string, string> = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };

/** The common spend source options, card_owners keyed by the account mask (2 to 4 characters) or the Plaid account id. */
export interface PlaidOptions extends SpendSourceOptions {
  auth: { client_id_env: string; secret_env: string; environment_env: string; access_tokens_env: string };
}

const optionsSchema = spendSourceOptions(
  /^([A-Za-z0-9]{2,4}|[A-Za-z0-9_-]{8,})$/,
  object({ client_id_env: envName("PLAID_CLIENT_ID"), secret_env: envName("PLAID_SECRET"), environment_env: envName("PLAID_ENV"), access_tokens_env: envName("PLAID_ACCESS_TOKENS") }),
);

/** Account from /transactions/sync `accounts` (Plaid AccountBase). Balances are in dollars, not cents. */
export interface PlaidAccount {
  account_id: string;
  mask?: string | null;
  name?: string | null;
  official_name?: string | null;
  type?: string | null;
  subtype?: string | null;
  balances?: { available?: number | null; current?: number | null; limit?: number | null; iso_currency_code?: string | null; unofficial_currency_code?: string | null } | null;
}

/**
 * Transaction from /transactions/sync `added` and `modified`. `amount` is in dollars, positive when money leaves the
 * account (a purchase) and negative when it comes in (a refund, a credit, a payment to the card). `date` is the posted
 * day (the pending day while `pending`).
 */
export interface PlaidTransaction {
  transaction_id: string;
  account_id: string;
  amount?: number | null;
  iso_currency_code?: string | null;
  unofficial_currency_code?: string | null;
  date?: string | null;
  authorized_date?: string | null;
  name?: string | null;
  merchant_name?: string | null;
  pending?: boolean | null;
  pending_transaction_id?: string | null;
  account_owner?: string | null;
  /** Legacy category (deprecated by Plaid); read only when personal_finance_category is missing. */
  category?: string[] | null;
  personal_finance_category?: { primary?: string | null; detailed?: string | null } | null;
}

interface SyncResponse {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: { transaction_id: string }[];
  accounts: PlaidAccount[];
  next_cursor?: string;
  has_more?: boolean;
  transactions_update_status?: string;
}

/** Raw record kinds: transactions by id on their (posted or pending) day, accounts by id. */
export const PLAID_KINDS = { transaction: "plaid.transaction", account: "plaid.account" } as const;

/**
 * Money that is not card spend: payments to the card, transfers, fees and interest (as Brex skips fees and transfers),
 * and income on the card (statement credits, cashback, rewards), which is not a refund of a charge.
 */
const NOT_SPEND = new Set(["TRANSFER_IN", "TRANSFER_OUT", "LOAN_PAYMENTS", "BANK_FEES", "INCOME"]);
/** The same, by the legacy top-level category, for a transaction with no personal_finance_category. */
const NOT_SPEND_LEGACY = new Set(["Payment", "Transfer", "Bank Fees", "Interest"]);

/**
 * Dollars (a float, as Plaid sends money) to whole cents, half away from zero (1.005 is 101 cents, -1.005 -101); null
 * when it is not a finite number or not a safe integer of cents. toFixed(2) first drops the float error of v * 100.
 */
function dollarsToCents(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const c = Number((v * 100).toFixed(2));
  const cents = Math.sign(c) * Math.round(Math.abs(c));
  return Number.isSafeInteger(cents) ? cents + 0 : null; // + 0: -0 becomes 0
}

/** A credit account is a card. Depository, loan and investment accounts are not read as cards. */
const isCard = (a: PlaidAccount | undefined): a is PlaidAccount => a?.type === "credit";

/**
 * A Plaid account on the ledger, as a card. Card rules match it by its mask (account names are product names, shared
 * by every card of a product), else its name, else its id. There is no cardholder: the user is the account itself, so
 * card_owners can name it by mask or account id.
 */
export function ledgerCard(a: PlaidAccount): LedgerCard {
  const name = a.name || a.official_name || null;
  return {
    id: a.account_id,
    ruleName: a.mask || name || a.account_id,
    displayName: name && a.mask ? `${name} ending ${a.mask}` : a.mask ? `card ending ${a.mask}` : (name ?? a.account_id),
    last4: a.mask ?? null,
    userId: a.account_id,
    active: true,
    limitCents: dollarsToCents(a.balances?.limit),
    availableCents: dollarsToCents(a.balances?.available),
    period: null,
    currency: a.balances?.iso_currency_code || a.balances?.unofficial_currency_code || "USD",
  };
}

/**
 * A Plaid transaction on the ledger. On a card (a credit account): a positive amount is usage, a negative one a refund;
 * a pending one is skipped until it posts (it then comes back as a new posted transaction); a payment, transfer, fee or
 * interest, or income (a statement credit, cashback, a reward) is skipped. A transaction with no amount is skipped
 * (counted as no_amount in plaid_read). Any transaction on another kind of account is skipped. The amount is USD cents
 * only when Plaid gives it in USD; else there is no USD amount (skipped and counted as non-USD). The descriptor is the
 * merchant name, else the transaction name. Plaid has no MCC.
 */
export function ledgerCharge(t: PlaidTransaction, account: PlaidAccount | undefined): LedgerCharge {
  const primary = t.personal_finance_category?.primary;
  const transfer = primary ? NOT_SPEND.has(primary) : NOT_SPEND_LEGACY.has(t.category?.[0] ?? "");
  const cents = dollarsToCents(t.amount);
  const kind = t.pending || !isCard(account) || transfer || cents == null ? null : cents < 0 ? "refund" : "usage";
  return {
    id: t.transaction_id,
    kind,
    date: t.date?.slice(0, 10) ?? null,
    usd: t.iso_currency_code === "USD" ? { cents: cents == null ? null : Math.abs(cents) } : null,
    descriptor: t.merchant_name || t.name || "(unknown merchant)",
    merchantName: t.merchant_name ?? "",
    mcc: null,
    cardId: t.account_id,
  };
}

/** Stored Plaid records -> the normalized ledger: credit accounts as cards, no users, no declines. */
export function normalizePlaid(records: RawRecord[]): LedgerRead {
  const accounts = new Map(payloads<PlaidAccount>(records, PLAID_KINDS.account).map((a) => [a.account_id, a]));
  return {
    cards: [...accounts.values()].filter(isCard).map(ledgerCard),
    users: [],
    charges: payloads<PlaidTransaction>(records, PLAID_KINDS.transaction).map((t) => ledgerCharge(t, accounts.get(t.account_id))),
    declines: [],
  };
}

/** The API host for PLAID_ENV (sandbox or production). Anything else is a config error, said loudly. */
export function plaidHost(env: string | undefined, envVar: string): string {
  const key = (env ?? "").trim().toLowerCase();
  // Own keys only: PLAID_ENV=constructor or __proto__ must not find Object.prototype members.
  const host = Object.hasOwn(HOSTS, key) ? HOSTS[key] : undefined;
  if (!host) throw new ConnectorError(`plaid: env var ${envVar} must be sandbox or production`);
  return host;
}

/** The access tokens in one env value: separated by commas or white space, each once. */
export function accessTokens(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(/[\s,]+/).filter(Boolean))];
}

/**
 * Plaid's error type and code from an error body ("INVALID_INPUT INVALID_API_KEYS"), or null. Only those two fields,
 * and only when they are plain upper-case codes: never the message, which can echo the request.
 */
async function plaidErrorCode(res: Awaited<ReturnType<FetchLike>>): Promise<string | null> {
  try {
    const body = (await res.json()) as { error_type?: unknown; error_code?: unknown } | null;
    const codes = [body?.error_type, body?.error_code].filter((c): c is string => typeof c === "string" && /^[A-Z_]{1,64}$/.test(c));
    return codes.length ? codes.join(" ") : null;
  } catch {
    return null;
  }
}

/** One Item read from the start (no stored cursor), every page until has_more is false. */
async function syncItem(client: VendorClient, token: string): Promise<{ pages: SyncResponse[] }> {
  const pages = await client.pages<SyncResponse, string>(SYNC, async (cursor) => {
    const body = await client.post(SYNC, JSON.stringify({ access_token: token, count: PAGE_SIZE, ...(cursor ? { cursor } : {}) }));
    const page: SyncResponse = {
      added: listField<PlaidTransaction>(body, "added", SOURCE, SYNC),
      modified: listField<PlaidTransaction>(body, "modified", SOURCE, SYNC),
      removed: listField<{ transaction_id: string }>(body, "removed", SOURCE, SYNC),
      accounts: listField<PlaidAccount>(body, "accounts", SOURCE, SYNC),
    };
    const b = body as { has_more?: unknown; transactions_update_status?: unknown };
    if (typeof b.has_more !== "boolean") throw unexpectedShape(SOURCE, SYNC);
    const next = b.has_more ? fieldCursor(body, "next_cursor") : null;
    if (b.has_more && !next) throw unexpectedShape(SOURCE, SYNC);
    page.transactions_update_status = typeof b.transactions_update_status === "string" ? b.transactions_update_status : undefined;
    return { items: [page], next };
  });
  return { pages };
}

/** Plaid errors about one Item only (it needs Link update mode, or its token is bad): the other Items are read. */
const ITEM_ONLY = /^ITEM_ERROR\b|\bINVALID_ACCESS_TOKEN\b/;

/**
 * A failed Item's error, naming the Item by its index (never its token): with Plaid's error code when Plaid answered
 * (an HTTP status), else the original cause (a network error). The network code is kept.
 */
function itemError(e: unknown, code: string | null, i: number, n: number): unknown {
  if (!(e instanceof ApiError)) return e;
  const prefix = `${e.platform} ${e.path} failed${e.status != null ? ` (HTTP ${e.status})` : ""}`;
  const original = e.message.startsWith(prefix) ? e.message.slice(prefix.length).replace(/^: /, "") : "";
  const cause = e.status != null && code ? `Plaid ${code}` : original;
  return new ApiError(SOURCE, e.path, e.status, `${cause ? `${cause}, ` : ""}item ${i + 1} of ${n}`, e.code);
}

/** Every Item synced once for one collect (all of its ranges): the merged rows, and how each Item's read went. */
interface SyncRead {
  /** Transactions with an id, an account id and a day, by id. */
  txs: Map<string, PlaidTransaction>;
  /** Rows with no id, account id or day. Unreadable when they fall in a range (by date, else authorized_date). */
  bad: (PlaidTransaction | null)[];
  accounts: Map<string, PlaidAccount>;
  accountsNoId: number;
  removedNoId: number;
  /** Items (1-based) whose history Plaid has not finished loading (update status not HISTORICAL_UPDATE_COMPLETE). */
  loading: number[];
  /** Items (1-based) that failed alone (re-login and the like); the others were read. */
  failed: number[];
  /** The last day a range of this read was given: a later range also gets the days before it that no range got. */
  servedTo: string | null;
}

/**
 * One sync per read: the collect calls fetch once per planned range with the same read cache (CollectContext.readCache),
 * so the ranges share one read of each Item's history (keyed by connector, time, host and a hash of the tokens). The
 * collect clears the cache when the read ends, so no Item's history stays in memory after it. Without a read cache
 * (outside a collect), each fetch syncs on its own.
 */
class HeldSync {
  readonly read: Promise<SyncRead>;
  constructor(read: Promise<SyncRead>) {
    this.read = read;
  }
}

/**
 * Every access token's Item through /transactions/sync, from the start (this first pass keeps no cursor). An Item that
 * fails alone (ITEM_ONLY) is logged (plaid_item_failed) and the others are read; any other error, or every Item
 * failing, fails the read, with Plaid's error code when it sent one and the Item's index.
 */
async function syncAll(ctx: CollectContext<PlaidOptions>, host: string, tokens: string[]): Promise<SyncRead> {
  // Plaid sends why a call failed in the body (error_type, error_code); the shared client keeps only the status.
  let lastCode: string | null = null;
  const fetchImpl: FetchLike = async (url, init) => {
    lastCode = null; // a retry that ends in a network error must not carry an earlier attempt's code
    const res = await ctx.fetchImpl(url, init);
    if (!res.ok) lastCode = await plaidErrorCode(res);
    return res;
  };
  const client = vendorClient({ source: SOURCE, base: host, headers: { "PLAID-CLIENT-ID": ctx.secrets.client_id_env ?? "", "PLAID-SECRET": ctx.secrets.secret_env ?? "", "Content-Type": "application/json" }, fetchImpl, log: ctx.log, maxPages: MAX_PAGES });
  const read: SyncRead = { txs: new Map(), bad: [], accounts: new Map(), accountsNoId: 0, removedNoId: 0, loading: [], failed: [], servedTo: null };
  let firstError: unknown = null;
  for (const [i, token] of tokens.entries()) {
    const t0 = Date.now();
    let pages: SyncResponse[];
    try {
      ({ pages } = await syncItem(client, token));
    } catch (e) {
      const err = itemError(e, lastCode, i, tokens.length);
      if (!(e instanceof ApiError && e.status != null && lastCode && ITEM_ONLY.test(lastCode))) throw err;
      ctx.log({ event: "plaid_item_failed", connector: ctx.id, item: i + 1, items: tokens.length, ...errorFields(err), note: "this Item is not read and nothing stored is removed until it is fixed (Plaid Link update mode)", ms: Date.now() - t0 });
      read.failed.push(i + 1);
      firstError ??= err;
      continue;
    }
    let added = 0;
    for (const p of pages) {
      for (const a of p.accounts) if (a?.account_id) read.accounts.set(a.account_id, a);
      for (const t of [...p.added, ...p.modified]) {
        if (!t?.transaction_id || !t.account_id || !t.date) read.bad.push(t ?? null);
        else {
          read.txs.set(t.transaction_id, t);
          added++;
        }
      }
      for (const r of p.removed) {
        if (r?.transaction_id) read.txs.delete(r.transaction_id);
        else read.removedNoId++;
      }
    }
    // Every page repeats the Item's accounts: count the ones with no id once, on the last page.
    read.accountsNoId += (pages.at(-1)?.accounts ?? []).filter((a) => !a?.account_id).length;
    const status = pages.at(-1)?.transactions_update_status ?? null;
    if (status !== "HISTORICAL_UPDATE_COMPLETE") read.loading.push(i + 1);
    ctx.log({ event: "plaid_item_read", connector: ctx.id, item: i + 1, pages: pages.length, transactions: added, update_status: status, ms: Date.now() - t0 });
  }
  if (read.failed.length === tokens.length) throw firstError;
  return read;
}

/**
 * The vendor read for one range: each Item is synced once per collect (syncAll), then this range gets the transactions
 * on its days (posted, or pending), up to window.to, plus any earlier day no range of this read got yet: history Plaid
 * sends late (before the window, or between ranges) is stored, not dropped. Only the window is complete (stored
 * records in it that the read lacks are removed), and only when every Item was read and Plaid had finished loading
 * every Item's history. No rule applies here.
 */
async function fetchPlaid(ctx: CollectContext<PlaidOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const auth = ctx.options.auth;
  const host = plaidHost(ctx.secrets.environment_env, auth.environment_env);
  const tokens = accessTokens(ctx.secrets.access_tokens_env);
  if (!tokens.length) throw new ConnectorError(`plaid: no access token in env var ${auth.access_tokens_env}`);
  const key = ["plaid.sync", ctx.id, ctx.now.getTime(), host, createHash("sha256").update(tokens.join("\n")).digest("hex")].join("\u0000");
  const cache = ctx.readCache;
  const held = cache?.get(key);
  let sync = held instanceof HeldSync ? held : null;
  if (!sync) {
    const entry = new HeldSync(syncAll(ctx, host, tokens));
    if (cache) {
      cache.set(key, entry);
      entry.read.catch(() => cache.get(key) === entry && cache.delete(key));
    }
    sync = entry;
  }
  const read = await sync.read;
  const { from, to } = ctx.window;
  const dayOf = (t: PlaidTransaction) => t.date!.slice(0, 10);
  const servedTo = read.servedTo;
  const txs = [...read.txs.values()].filter((t) => {
    const d = dayOf(t);
    return d <= to && (d >= from || servedTo == null || d > servedTo);
  });
  if (servedTo == null || to > servedTo) read.servedTo = to;
  // A row that cannot be stored makes the read incomplete only when it falls in this window: an old bad row does not.
  const badDays = read.bad.map((t) => (t?.date || t?.authorized_date || "").slice(0, 10));
  const unreadable = badDays.filter((d) => d && d >= from && d <= to).length;
  const undated = badDays.filter((d) => !d).length;
  const unknownAccount = txs.filter((t) => !read.accounts.has(t.account_id)).length;
  if (unknownAccount) ctx.log({ event: "plaid_unknown_account", connector: ctx.id, transactions: unknownAccount, note: "transactions on an account Plaid did not list: not read as card charges" });
  const noAmount = txs.filter((t) => typeof t.amount !== "number" || !Number.isFinite(t.amount)).length;
  const complete = !read.failed.length && !read.loading.length;
  const records = [...entityRecords(PLAID_KINDS.account, [...read.accounts.values()], (a) => a.account_id), ...entityRecords(PLAID_KINDS.transaction, txs, (t) => t.transaction_id, dayOf)];
  const cards = [...read.accounts.values()].filter(isCard).length;
  ctx.log({
    event: "plaid_read",
    from,
    to,
    items: tokens.length,
    accounts: read.accounts.size,
    cards,
    transactions: txs.length,
    before_window: txs.filter((t) => dayOf(t) < from).length,
    pending: txs.filter((t) => t.pending).length,
    unreadable,
    undated,
    unknown_account: unknownAccount,
    accounts_no_id: read.accountsNoId,
    removed_no_id: read.removedNoId,
    no_amount: noAmount,
    complete,
    loading_items: read.loading,
    failed_items: read.failed,
    ms: Date.now() - started,
  });
  return { records, complete: complete ? [PLAID_KINDS.transaction] : [], unreadable };
}

export const plaid: Connector<PlaidOptions> = spendSource<PlaidOptions>({
  describe: {
    type: "plaid",
    vendor: "plaid",
    name: "Plaid (experimental)",
    defaultCategory: "payments-billing",
    costType: "card",
    kinds: ["sku", "other"],
    credentials: [
      { option: "client_id_env", what: "Plaid client id (Plaid Dashboard, Developers > Keys)", scope: "the Transactions product", readOnly: true, required: true },
      { option: "secret_env", what: "Plaid secret for the environment in environment_env", scope: "the Transactions product", readOnly: true, required: true },
      { option: "environment_env", what: "Plaid environment: sandbox or production", scope: "not a secret", readOnly: true, required: true },
      { option: "access_tokens_env", what: "One or more Plaid access tokens (one per linked Item), separated by commas", scope: "Items linked with the transactions product", readOnly: true, required: true },
    ],
    // Every read pages each Item's whole history (no stored cursor yet): every 6 hours, not every hour.
    everyHours: 6,
    settleDays: 3,
    rereadDays: 10,
    // https://plaid.com/docs/api/products/transactions/ : "up to 24 months of historical transaction data"
    // (days_requested is at most 730).
    history: vendorHistory(730),
    // 1: each card charge's line item and card id (card_charge.item, card_id: migration 011) for the By person card: stored history is rebuilt once.
    deriveVersion: 1,
    // Card charges post a few days after the swipe (pending -> posted), as on Brex.
    lookback: { days: 10 },
    experimental: "the Plaid spend source is experimental and needs testers: no real Plaid account has been read through it yet (docs/connectors.md)",
  },
  options: optionsSchema,
  fetch: fetchPlaid,
  normalize: normalizePlaid,
});
