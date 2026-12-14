import { envName, object } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { ApiError, listField, unexpectedShape } from "../../http.ts";
import type { FetchLike } from "../../types.ts";
import { fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { entityRecords, payloads } from "../raw.ts";
import { spendSource, spendSourceOptions, type LedgerCard, type LedgerCharge, type LedgerRead, type SpendSourceOptions } from "../spend-source/index.ts";
import type { CollectContext, Connector, FetchOutput, RawRecord } from "../types.ts";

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

/** Money that is not card spend: payments to the card, transfers, fees and interest (as Brex skips fees and transfers). */
const NOT_SPEND = new Set(["TRANSFER_IN", "TRANSFER_OUT", "LOAN_PAYMENTS", "BANK_FEES"]);
/** The same, by the legacy top-level category, for a transaction with no personal_finance_category. */
const NOT_SPEND_LEGACY = new Set(["Payment", "Transfer", "Bank Fees", "Interest"]);

/** Dollars (a float, as Plaid sends money) to whole cents; null when it is not a finite number. */
const dollarsToCents = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) : null);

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
 * interest is skipped. Any transaction on another kind of account is skipped. The amount is USD cents only when Plaid
 * gives it in USD; else there is no USD amount (skipped and counted as non-USD). The descriptor is the merchant name,
 * else the transaction name. Plaid has no MCC.
 */
export function ledgerCharge(t: PlaidTransaction, account: PlaidAccount | undefined): LedgerCharge {
  const primary = t.personal_finance_category?.primary;
  const transfer = primary ? NOT_SPEND.has(primary) : NOT_SPEND_LEGACY.has(t.category?.[0] ?? "");
  const cents = dollarsToCents(t.amount);
  const kind = t.pending || !isCard(account) || transfer ? null : cents != null && cents < 0 ? "refund" : "usage";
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
  const host = HOSTS[(env ?? "").trim().toLowerCase()];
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

/**
 * The vendor read: every access token's Item through /transactions/sync, from the start (this first pass keeps no
 * cursor), then the transactions posted (or pending) on or after the window start, and every account. No rule applies
 * here. An auth or API error fails the read, with Plaid's error code when it sent one; nothing is stored.
 */
async function fetchPlaid(ctx: CollectContext<PlaidOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const auth = ctx.options.auth;
  const host = plaidHost(ctx.secrets.environment_env, auth.environment_env);
  const tokens = accessTokens(ctx.secrets.access_tokens_env);
  if (!tokens.length) throw new ConnectorError(`plaid: no access token in env var ${auth.access_tokens_env}`);
  // Plaid sends why a call failed in the body (error_type, error_code); the shared client keeps only the status.
  let lastCode: string | null = null;
  const fetchImpl: FetchLike = async (url, init) => {
    const res = await ctx.fetchImpl(url, init);
    lastCode = res.ok ? null : await plaidErrorCode(res);
    return res;
  };
  const client = vendorClient({ source: SOURCE, base: host, headers: { "PLAID-CLIENT-ID": ctx.secrets.client_id_env ?? "", "PLAID-SECRET": ctx.secrets.secret_env ?? "", "Content-Type": "application/json" }, fetchImpl, log: ctx.log, maxPages: MAX_PAGES });
  const txs = new Map<string, PlaidTransaction>();
  const accounts = new Map<string, PlaidAccount>();
  const statuses: (string | null)[] = [];
  let unreadable = 0;
  for (const [i, token] of tokens.entries()) {
    const t0 = Date.now();
    let pages: SyncResponse[];
    try {
      ({ pages } = await syncItem(client, token));
    } catch (e) {
      if (e instanceof ApiError && lastCode) throw new ApiError(SOURCE, e.path, e.status, `Plaid ${lastCode}`);
      throw e;
    }
    let added = 0;
    for (const p of pages) {
      for (const a of p.accounts) if (a?.account_id) accounts.set(a.account_id, a);
      for (const t of [...p.added, ...p.modified]) {
        if (!t?.transaction_id || !t.account_id || !t.date) unreadable++;
        else {
          txs.set(t.transaction_id, t);
          added++;
        }
      }
      for (const r of p.removed) if (r?.transaction_id) txs.delete(r.transaction_id);
    }
    const status = pages.at(-1)?.transactions_update_status ?? null;
    statuses.push(status);
    ctx.log({ event: "plaid_item_read", connector: ctx.id, item: i + 1, pages: pages.length, transactions: added, update_status: status, ms: Date.now() - t0 });
  }
  const inWindow = [...txs.values()].filter((t) => t.date!.slice(0, 10) >= ctx.window.from);
  const records = [...entityRecords(PLAID_KINDS.account, [...accounts.values()], (a) => a.account_id), ...entityRecords(PLAID_KINDS.transaction, inWindow, (t) => t.transaction_id, (t) => t.date!.slice(0, 10))];
  const cards = [...accounts.values()].filter(isCard).length;
  ctx.log({ event: "plaid_read", from: ctx.window.from, to: ctx.window.to, items: tokens.length, accounts: accounts.size, cards, transactions: inWindow.length, pending: inWindow.filter((t) => t.pending).length, unreadable, update_status: statuses, ms: Date.now() - started });
  return { records, complete: [PLAID_KINDS.transaction], unreadable };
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
    // Card charges post a few days after the swipe (pending -> posted), as on Brex.
    lookback: { days: 10 },
    experimental: "the Plaid spend source is experimental and needs testers: no real Plaid account has been read through it yet (docs/connectors.md)",
  },
  options: optionsSchema,
  fetch: fetchPlaid,
  normalize: normalizePlaid,
});
