/**
* Plaid (EXPERIMENTAL, needs testers): a SpendSource read from the Plaid Transactions API (/transactions/sync). The
* fixtures copy the documented response shape with invented ids, names and amounts. No live Plaid account was used.
*/
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { ledgerCharge, normalizePlaid, plaid, PLAID_KINDS, type PlaidOptions, type PlaidTransaction } from "../src/connectors/plaid/index.ts";
import type { RawRecord } from "../src/connectors/types.ts";
import { personalByHolder } from "../src/dashboard/v2/model.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { ApiError } from "../src/http.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

const CLIENT_ID = "client-id-example-value";
const SECRET = "secret-example-value-do-not-log";
const TOKEN_A = "access-example-token-a";
const TOKEN_B = "access-example-token-b";
const SECRETS = { client_id_env: CLIENT_ID, secret_env: SECRET, environment_env: "sandbox", access_tokens_env: `${TOKEN_A}, ${TOKEN_B}` };
const WINDOW = { from: "2026-12-01", to: "2026-12-12", backfill: false };

const options = (over: Partial<PlaidOptions> = {}): PlaidOptions => ({
  merchants: [{ match: "vercel", card: null, service: "vercel", items: [] }],
  exclude: [],
  personal: { rules: [{ label: "drugstore", mcc: ["5912"], match: "^cvs" }], allow: [] },
  card_owners: { "1001": "Robin Example" },
  auth: { client_id_env: "PLAID_CLIENT_ID", secret_env: "PLAID_SECRET", environment_env: "PLAID_ENV", access_tokens_env: "PLAID_ACCESS_TOKENS" },
  ...over,
});

const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

interface Call {
  url: string;
  headers: Record<string, string>;
  body: { access_token?: string; cursor?: string; count?: number; client_id?: string; secret?: string };
}

/** A fake Plaid: token A has two pages (has_more, then the final page); token B has one empty page. */
function fakePlaid(fail: { status: number; body: unknown } | null = null): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(init?.body ?? "{}") as Call["body"];
    calls.push({ url, headers: init?.headers ?? {}, body });
    if (fail) return respond(fail.status, fail.body);
    if (new URL(url).pathname !== "/transactions/sync") return respond(404, {});
    if (body.access_token === TOKEN_A) return respond(200, fixture(body.cursor === "cursor-example-page-2" ? "plaid-sync-page2.json" : "plaid-sync-page1.json"));
    if (body.access_token === TOKEN_B) return respond(200, { accounts: [], added: [], modified: [], removed: [], next_cursor: "cursor-example-b", has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", request_id: "req-example-b" });
    return respond(400, fixture("plaid-error-invalid-keys.json"));
  };
  return { fetchImpl, calls };
}

async function read(over: { secrets?: Record<string, string>; fail?: { status: number; body: unknown } } = {}) {
  const logs: Record<string, unknown>[] = [];
  const fake = fakePlaid(over.fail ?? null);
  const out = await plaid.fetch!({ id: "plaid-cards", options: options(), secrets: over.secrets ?? SECRETS, window: WINDOW, now: new Date("2026-12-12T17:00:00Z"), fetchImpl: fake.fetchImpl, log: (m) => logs.push(m) });
  return { out, logs, calls: fake.calls };
}

const derive = (records: RawRecord[], o: PlaidOptions = options()) => {
  const logs: Record<string, unknown>[] = [];
  const out = plaid.derive!(records, { id: "plaid-cards", options: o, window: WINDOW, now: new Date("2026-12-12T17:00:00Z"), log: (m) => logs.push(m) });
  return { out, logs };
};

const charge = (records: RawRecord[], id: string) => normalizePlaid(records).charges.find((c) => c.id === id);

describe("plaid (experimental)", () => {
  it("pages /transactions/sync by cursor until has_more is false, for each access token", async () => {
    const { out, calls } = await read();
    assert.deepEqual(
      calls.map((c) => [c.url, c.body.access_token, c.body.cursor ?? null]),
      [
        ["https://sandbox.plaid.com/transactions/sync", TOKEN_A, null],
        ["https://sandbox.plaid.com/transactions/sync", TOKEN_A, "cursor-example-page-2"],
        ["https://sandbox.plaid.com/transactions/sync", TOKEN_B, null],
      ],
    );
    // The client id and secret go in Plaid's headers, never in the body.
    assert.ok(calls.every((c) => c.headers["PLAID-CLIENT-ID"] === CLIENT_ID && c.headers["PLAID-SECRET"] === SECRET && c.body.client_id == null && c.body.secret == null));
    const txs = out.records.filter((r) => r.kind === PLAID_KINDS.transaction);
    assert.deepEqual(txs.map((r) => r.key).sort(), ["txn-example-0001", "txn-example-0002", "txn-example-0003", "txn-example-0004", "txn-example-0005", "txn-example-0006", "txn-example-0007", "txn-example-0008"]);
    assert.equal(out.records.filter((r) => r.kind === PLAID_KINDS.account).length, 3, "accounts once each, though every page repeats them");
    assert.deepEqual(out.complete, [PLAID_KINDS.transaction]);
  });

  it("a purchase (positive amount) on a card is usage, in USD cents, on its posted day; the merchant name is the descriptor; no MCC", async () => {
    const { out } = await read();
    assert.deepEqual(charge(out.records, "txn-example-0001"), { id: "txn-example-0001", kind: "usage", date: "2026-12-03", usd: { cents: 12000 }, descriptor: "Vercel", merchantName: "Vercel", mcc: null, cardId: "acct-example-card-1001" });
  });

  it("a negative amount on a card is a refund (the cents as a positive amount; the ledger signs it)", async () => {
    const { out } = await read();
    assert.deepEqual(charge(out.records, "txn-example-0005"), { id: "txn-example-0005", kind: "refund", date: "2026-12-09", usd: { cents: 1450 }, descriptor: "CVS", merchantName: "CVS", mcc: null, cardId: "acct-example-card-1001" });
    const { out: d } = derive(out.records);
    assert.deepEqual(d.facts.map((f) => [f.service, f.date, f.kind, f.net]), [["vercel", "2026-12-03", "usage", 120], ["vercel", "2026-12-04", "refund", -20]]);
  });

  it("a pending transaction is skipped until it posts", async () => {
    const { out } = await read();
    assert.equal(charge(out.records, "txn-example-0003")?.kind, null);
    const { out: d } = derive(out.records);
    assert.ok(!d.held.some((h) => h.externalId === "txn-example-0003") && !d.facts.some((f) => f.date === "2026-12-08"));
  });

  it("a card payment and a transaction on a bank (non-credit) account are not card charges", async () => {
    const { out } = await read();
    assert.equal(charge(out.records, "txn-example-0006")?.kind, null, "AUTOMATIC PAYMENT is a transfer, not a refund");
    assert.equal(charge(out.records, "txn-example-0007")?.kind, null, "checking account debit");
  });

  it("a non-USD charge has no USD amount: skipped and counted in the log", async () => {
    const { out } = await read();
    assert.equal(charge(out.records, "txn-example-0008")?.usd, null);
    const { logs } = derive(out.records);
    assert.equal(logs.find((l) => l.event === "plaid_classified")?.skipped_non_usd, 1);
  });

  it("credit accounts are the cards: last four from the mask, limit and available in dollars; the holder from card_owners", async () => {
    const { out } = await read();
    const { out: d } = derive(out.records);
    assert.deepEqual(d.cards.map((c) => [c.externalId, c.name, c.limit, c.available, c.currency]), [["acct-example-card-1001", "Example Business Card ending 1001", 10000, 7500.25, "USD"], ["acct-example-card-eur-3003", "Example Euro Card ending 3003", 1000, 900, "EUR"]]);
    assert.deepEqual((d.cardCharges ?? []).map((c) => [c.externalId, c.cardLast4, c.cardholder]), [["txn-example-0001", "1001", "Robin Example"]]);
    assert.deepEqual(d.paymentEvents, [], "Plaid has no declines");
  });

  it("an auth error surfaces with Plaid's error code; no secret or token in the error or the logs", async () => {
    const logs: Record<string, unknown>[] = [];
    const fake = fakePlaid({ status: 400, body: fixture("plaid-error-invalid-keys.json") });
    const err = await plaid.fetch!({ id: "plaid-cards", options: options(), secrets: SECRETS, window: WINDOW, now: new Date(), fetchImpl: fake.fetchImpl, log: (m) => logs.push(m) }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof ApiError, "an ApiError, so the run records the source as failed");
    assert.match(err.message, /plaid .*HTTP 400.*INVALID_INPUT INVALID_API_KEYS/);
    assert.equal(fake.calls.length, 1, "a 400 is not retried");
    const seen = err.message + JSON.stringify(logs);
    for (const s of [CLIENT_ID, SECRET, TOKEN_A, TOKEN_B]) assert.ok(!seen.includes(s), `${s} leaked`);
  });

  it("a successful read logs no secret or token", async () => {
    const { logs } = await read();
    const seen = JSON.stringify(logs);
    for (const s of [CLIENT_ID, SECRET, TOKEN_A, TOKEN_B]) assert.ok(!seen.includes(s), `${s} leaked`);
    assert.ok(logs.some((l) => l.event === "plaid_read" && l.transactions === 8 && l.pending === 1 && l.items === 2));
  });

  it("PLAID_ENV must be sandbox or production; no access token is an error", async () => {
    await assert.rejects(read({ secrets: { ...SECRETS, environment_env: "staging" } }), /PLAID_ENV.*sandbox or production/);
    await assert.rejects(read({ secrets: { ...SECRETS, access_tokens_env: " , " } }), /no access token/);
    const { calls } = await read({ secrets: { ...SECRETS, environment_env: "production" } });
    assert.ok(calls.every((c) => c.url.startsWith("https://production.plaid.com/")));
  });

  it("PLAID_ENV that names an Object.prototype key (constructor, __proto__, toString) is the same config error, before any request", async () => {
    for (const env of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const fake = fakePlaid();
      await assert.rejects(plaid.fetch!({ id: "plaid-cards", options: options(), secrets: { ...SECRETS, environment_env: env }, window: WINDOW, now: new Date("2026-12-12T17:00:00Z"), fetchImpl: fake.fetchImpl, log: () => {} }), /PLAID_ENV.*sandbox or production/, env);
      assert.deepEqual(fake.calls, [], `${env}: no request`);
    }
  });

  it("end to end: a Plaid refund pairs with its charge in the personal-looking charges (0.8.5 matching)", async () => {
    const { out } = await read();
    const toRows = (records: RawRecord[]) => {
      const { out: d } = derive(records);
      return d.held.map((h) => ({ id: h.externalId, day: h.date, merchant: h.merchant, amount: h.amount, card: h.card, cardLast4: h.cardLast4 ?? null, cardholder: h.cardholder ?? null, detail: h.detail ?? null }));
    };
    // Both the $14.50 charge and its refund are held as personal-looking, on the same card and merchant.
    const rows = toRows(out.records);
    assert.deepEqual(rows.filter((r) => r.merchant === "CVS").map((r) => [r.id, r.day, r.amount, r.cardLast4]), [["txn-example-0002", "2026-12-02", 14.5, "1001"], ["txn-example-0005", "2026-12-09", -14.5, "1001"]]);
    assert.deepEqual(personalByHolder(rows), [], "the full refund cancels its charge");
    // Without the refund, the charge is listed.
    const groups = personalByHolder(toRows(out.records.filter((r) => r.key !== "txn-example-0005")));
    assert.deepEqual(groups.map((g) => [g.holder, g.count, g.refunds, g.total]), [["Robin Example", 1, 0, 14.5]]);
  });

  it("is registered, configurable, and says it is experimental (collect logs it when Plaid is read: test/experimental-notice.test.ts)", () => {
    const yaml = DASH_YAML.replace("connectors:\n", "connectors:\n  plaid-cards:\n    type: plaid\n    card_owners: { \"1001\": Robin Example, acct-example-card-eur-3003: Sam Example }\n    auth: { client_id_env: PLAID_CLIENT_ID, secret_env: PLAID_SECRET, environment_env: PLAID_ENV, access_tokens_env: PLAID_ACCESS_TOKENS }\n");
    const k = parseConfig(yaml).connectors.find((c) => c.id === "plaid-cards");
    assert.ok(k?.enabled);
    assert.equal(k.connector.describe.type, "plaid");
    assert.match(String(k.connector.describe.experimental), /needs testers/);
  });
});

/** A card account and a transaction on it, for the review-fix cases below. */
const CARD = { account_id: "acct-example-card-1001", mask: "1001", name: "Example Business Card", type: "credit", subtype: "credit card", balances: { iso_currency_code: "USD" } };
const txn = (id: string, date: string | null, amount: number | null = 10, over: Partial<PlaidTransaction> = {}): PlaidTransaction => ({ transaction_id: id, account_id: CARD.account_id, amount, iso_currency_code: "USD", date, name: "EXAMPLE HOSTING INC.", merchant_name: "Example Hosting", pending: false, personal_finance_category: { primary: "GENERAL_SERVICES" }, ...over });
const syncPage = (over: Record<string, unknown> = {}) => ({ accounts: [CARD], added: [], modified: [], removed: [], next_cursor: "cursor-example-end", has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", request_id: "req-example", ...over });

/** A fake Plaid that answers each access token from `answer`: a response, or a thrown network error. */
function scripted(answer: (token: string, n: number) => { status: number; body: unknown; headers?: Record<string, string> } | Error): { fetchImpl: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const token = String((JSON.parse(init?.body ?? "{}") as { access_token?: string }).access_token);
    calls.push(token);
    const a = answer(token, calls.filter((c) => c === token).length);
    if (a instanceof Error) throw a;
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body, headers: { get: (h: string) => a.headers?.[h.toLowerCase()] ?? null } };
  };
  return { fetchImpl, calls };
}

async function readWith(fetchImpl: FetchLike, window = WINDOW) {
  const logs: Record<string, unknown>[] = [];
  const out = await plaid.fetch!({ id: "plaid-cards", options: options(), secrets: SECRETS, window, now: new Date("2026-12-12T17:00:00Z"), fetchImpl, log: (m) => logs.push(m) });
  return { out, logs, read: logs.find((l) => l.event === "plaid_read") ?? {} };
}

const txKeys = (records: RawRecord[]) => records.filter((r) => r.kind === PLAID_KINDS.transaction).map((r) => `${r.key} ${r.day}`).sort();

describe("plaid review fixes (PR 17)", () => {
  it("1a: a read while Plaid is still loading history (not HISTORICAL_UPDATE_COMPLETE) does not authorize deletion", async () => {
    const { fetchImpl } = scripted((token) => ({ status: 200, body: syncPage({ added: token === TOKEN_A ? [txn("t-a", "2026-12-03")] : [], transactions_update_status: token === TOKEN_A ? "INITIAL_UPDATE_COMPLETE" : "HISTORICAL_UPDATE_COMPLETE" }) }));
    const { out, read } = await readWith(fetchImpl);
    assert.deepEqual(out.complete, [], "stored charges are kept while Plaid has not sent the whole history");
    assert.deepEqual(txKeys(out.records), ["t-a 2026-12-03"]);
    assert.equal(read.complete, false);
  });

  it("1b: history that arrives after the window start (late history) is stored, not dropped", async () => {
    const { fetchImpl } = scripted((token) => ({ status: 200, body: syncPage({ added: token === TOKEN_A ? [txn("t-old", "2026-10-15"), txn("t-new", "2026-12-03")] : [] }) }));
    const { out } = await readWith(fetchImpl);
    assert.deepEqual(txKeys(out.records), ["t-new 2026-12-03", "t-old 2026-10-15"]);
    assert.deepEqual(out.complete, [PLAID_KINDS.transaction]);
    assert.equal(out.covered, undefined, "deletion stays inside the window; the late history is added, never removed");
  });

  it("2: a dateless or keyless row outside the window does not count as unreadable; one inside the window does", async () => {
    const old = scripted((token) => ({ status: 200, body: syncPage({ added: token === TOKEN_A ? [txn("", "2024-01-02"), txn("t-undated", null, 10, { authorized_date: "2024-01-01" }), txn("t-ok", "2026-12-03")] : [] }) }));
    const a = await readWith(old.fetchImpl);
    assert.equal(a.out.unreadable, 0, "an ancient bad row must not turn off stale-record cleanup");
    assert.deepEqual(a.out.complete, [PLAID_KINDS.transaction]);
    const recent = scripted((token) => ({ status: 200, body: syncPage({ added: token === TOKEN_A ? [txn("", "2026-12-04"), txn("t-ok", "2026-12-03")] : [] }) }));
    assert.equal((await readWith(recent.fetchImpl)).out.unreadable, 1);
  });

  it("3: a statement credit, cashback or reward (INCOME) on a card is not a refund", () => {
    assert.equal(ledgerCharge(txn("t-cashback", "2026-12-03", -25, { personal_finance_category: { primary: "INCOME", detailed: "INCOME_OTHER_INCOME" } }), CARD).kind, null);
  });

  it("4a: a network error on the last retry is not reported with an earlier attempt's Plaid code", async () => {
    const netErr = Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    const { fetchImpl } = scripted((_t, n) => (n < 3 ? { status: 500, body: { error_type: "API_ERROR", error_code: "INTERNAL_SERVER_ERROR" }, headers: { "retry-after": "0" } } : netErr));
    const err = await readWith(fetchImpl).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ApiError);
    assert.doesNotMatch(err.message, /API_ERROR/);
    assert.equal(err.status, null);
    assert.equal(err.code, "UND_ERR_CONNECT_TIMEOUT", "the network code is kept");
  });

  it("4b: a failed Item is named by its index (never its token), and the Plaid code is kept", async () => {
    const { fetchImpl } = scripted(() => ({ status: 400, body: { error_type: "INVALID_INPUT", error_code: "INVALID_API_KEYS" } }));
    const err = await readWith(fetchImpl).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ApiError);
    assert.match(err.message, /HTTP 400.*Plaid INVALID_INPUT INVALID_API_KEYS.*item 1 of 2/);
    for (const s of [TOKEN_A, TOKEN_B]) assert.ok(!err.message.includes(s));
  });

  it("4c: one Item needing re-login does not fail the others; it is logged loudly and the read authorizes no deletion", async () => {
    const { fetchImpl } = scripted((token) => (token === TOKEN_B ? { status: 400, body: { error_type: "ITEM_ERROR", error_code: "ITEM_LOGIN_REQUIRED" } } : { status: 200, body: syncPage({ added: [txn("t-a", "2026-12-03")] }) }));
    const { out, logs } = await readWith(fetchImpl);
    assert.deepEqual(txKeys(out.records), ["t-a 2026-12-03"], "Item 1 is read");
    assert.deepEqual(out.complete, [], "the failed Item's stored charges are not removed");
    const failed = logs.find((l) => l.event === "plaid_item_failed");
    assert.equal(failed?.item, 2);
    assert.match(String(failed?.error), /ITEM_ERROR ITEM_LOGIN_REQUIRED/);
    assert.ok(!JSON.stringify(logs).includes(TOKEN_B));
    // Every Item failing still fails the read.
    const all = scripted(() => ({ status: 400, body: { error_type: "ITEM_ERROR", error_code: "ITEM_LOGIN_REQUIRED" } }));
    await assert.rejects(readWith(all.fetchImpl), /ITEM_LOGIN_REQUIRED.*item 1 of 2/);
  });

  it("5: window.to is honored, and several ranges in one read page Plaid once", async () => {
    const { fetchImpl, calls } = scripted((token) => ({ status: 200, body: syncPage({ added: token === TOKEN_A ? [txn("t-sep", "2026-09-10"), txn("t-oct", "2026-10-15"), txn("t-dec", "2026-12-03"), txn("t-late", "2026-12-11")] : [] }) }));
    const now = new Date("2026-12-12T17:00:00Z");
    const readCache = new Map<string, unknown>();
    const run = (from: string, to: string) => plaid.fetch!({ id: "plaid-cards", options: options(), secrets: SECRETS, window: { from, to, backfill: true }, now, fetchImpl, log: () => {}, readCache });
    const first = await run("2026-09-01", "2026-09-30");
    const second = await run("2026-12-01", "2026-12-05");
    assert.deepEqual(txKeys(first.records), ["t-sep 2026-09-10"], "nothing after window.to");
    assert.deepEqual(txKeys(second.records), ["t-dec 2026-12-03", "t-oct 2026-10-15"], "the second range gets its own days and the history between the ranges, nothing after its end");
    assert.deepEqual(calls, [TOKEN_A, TOKEN_B], "each Item is paged once for the whole read");
  });

  it("5b: outside a collect (no read cache) nothing is kept: a second fetch with the same fetchImpl and time pages Plaid again", async () => {
    const { fetchImpl, calls } = scripted(() => ({ status: 200, body: syncPage({ added: [txn("t-dec", "2026-12-03")] }) }));
    await readWith(fetchImpl);
    await readWith(fetchImpl);
    assert.deepEqual(calls, [TOKEN_A, TOKEN_B, TOKEN_A, TOKEN_B], "no sync is held in module memory between reads");
  });

  it("6: unknown accounts, id-less accounts and removed rows, and missing amounts are counted; cents are rounded safely", async () => {
    const { fetchImpl } = scripted((token) => ({
      status: 200,
      body: syncPage({ accounts: token === TOKEN_A ? [CARD, { type: "credit", mask: "9999" }] : [], added: token === TOKEN_A ? [txn("t-ghost", "2026-12-03", 10, { account_id: "acct-example-unlisted" }), txn("t-noamt", "2026-12-04", null)] : [], removed: token === TOKEN_A ? [{}] : [] }),
    }));
    const { read, logs } = await readWith(fetchImpl);
    assert.equal(read.unknown_account, 1);
    assert.equal(read.accounts_no_id, 1);
    assert.equal(read.removed_no_id, 1);
    assert.equal(read.no_amount, 1);
    assert.ok(logs.some((l) => l.event === "plaid_unknown_account" && l.transactions === 1));
    assert.equal(ledgerCharge(txn("t-noamt", "2026-12-04", null), CARD).kind, null, "no usage row with null cents");
    assert.deepEqual(ledgerCharge(txn("t-round", "2026-12-04", 1.005), CARD).usd, { cents: 101 });
    const r = ledgerCharge(txn("t-round-refund", "2026-12-04", -1.005), CARD);
    assert.deepEqual([r.kind, r.usd], ["refund", { cents: 101 }]);
  });
});

const DB_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const DB_CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
storage: { database_url_env: TEST_RAW_DB }
collect: { backfill_from: 2026-11-01 }
connectors:
  plaid-cards:
    type: plaid
    merchants:
      - { match: "^example hosting", service: hosting }
    auth: { client_id_env: PLAID_CLIENT_ID, secret_env: PLAID_SECRET, environment_env: PLAID_ENV, access_tokens_env: PLAID_ACCESS_TOKENS }
services:
  hosting: { name: Example Hosting, category: hosting, cost_type: card, primary_connector: plaid-cards }
`);

describe("plaid review fixes on Postgres (PR 17): what the raw store keeps", { skip: !DB_URL ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const state = { txs: [] as PlaidTransaction[], status: "HISTORICAL_UPDATE_COMPLETE" };
  const sync = scripted(() => ({ status: 200, body: syncPage({ added: state.txs, transactions_update_status: state.status }) }));
  const dbEnv = { PLAID_CLIENT_ID: CLIENT_ID, PLAID_SECRET: SECRET, PLAID_ENV: "sandbox", PLAID_ACCESS_TOKENS: TOKEN_A };
  const collect = (now: string, extra: { backfillFrom?: string } = {}) => collectOnce({ config: DB_CONFIG, db, env: dbEnv, now: new Date(now), fetchImpl: sync.fetchImpl, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, force: true, ...extra });
  const stored = async () => (await db.query<{ row: string }>("select key || ' ' || day as row from raw_record where connector = 'plaid-cards' and kind = $1 order by key", [PLAID_KINDS.transaction])).rows.map((r) => r.row);

  before(async () => {
    refuseUnlessTestDatabase(DB_URL!);
    db = connect(DB_URL!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("1a: a read during Plaid's historical update keeps stored charges it does not list", async () => {
    state.txs = [txn("t-a", "2026-12-03"), txn("t-b", "2026-12-05")];
    assert.equal((await collect("2026-12-09T21:00:00Z")).good, true);
    assert.deepEqual(await stored(), ["t-a 2026-12-03", "t-b 2026-12-05"]);
    state.txs = [txn("t-a", "2026-12-03")];
    state.status = "INITIAL_UPDATE_COMPLETE";
    assert.equal((await collect("2026-12-10T03:00:00Z")).good, true);
    assert.deepEqual(await stored(), ["t-a 2026-12-03", "t-b 2026-12-05"], "t-b is not deleted by a partial read");
  });

  it("1b: late history (before the incremental window) is stored once Plaid sends it", async () => {
    state.txs = [txn("t-a", "2026-12-03"), txn("t-b", "2026-12-05"), txn("t-old", "2026-11-03")];
    state.status = "HISTORICAL_UPDATE_COMPLETE";
    assert.equal((await collect("2026-12-10T09:00:00Z")).good, true);
    assert.deepEqual(await stored(), ["t-a 2026-12-03", "t-b 2026-12-05", "t-old 2026-11-03"]);
  });

  it("5c: the sync is held only for one collect: the read cache is empty after it, and a second collect at the same time reads Plaid again", async () => {
    const original = plaid.fetch!;
    const caches: Map<string, unknown>[] = [];
    plaid.fetch = (ctx) => {
      if (ctx.readCache) caches.push(ctx.readCache);
      return original(ctx);
    };
    try {
      state.txs = [txn("t-a", "2026-12-03")];
      state.status = "HISTORICAL_UPDATE_COMPLETE";
      sync.calls.length = 0;
      assert.equal((await collect("2026-12-11T15:00:00Z", { backfillFrom: "2026-09-01" })).good, true);
      assert.ok(caches.length >= 2, "the collect read several ranges, each with the read cache");
      assert.equal(new Set(caches).size, 1, "one cache for every range of one read");
      assert.equal(caches[0].size, 0, "nothing is held once the collect ends");
      state.txs = [txn("t-a", "2026-12-03"), txn("t-new", "2026-12-04")];
      assert.equal((await collect("2026-12-11T15:00:00Z")).good, true);
      assert.deepEqual(sync.calls, [TOKEN_A, TOKEN_A], "the second collect synced again, not from the memory of the first");
      assert.ok((await stored()).includes("t-new 2026-12-04"), "the second collect stored what Plaid sends now");
    } finally {
      plaid.fetch = original;
    }
  });

  it("5: a backfill with several ranges pages Plaid once, and each range keeps its own days", async () => {
    state.txs = [txn("t-a", "2026-12-03"), txn("t-b", "2026-12-05"), txn("t-old", "2026-11-03"), txn("t-sep", "2026-09-10")];
    sync.calls.length = 0;
    assert.equal((await collect("2026-12-10T15:00:00Z", { backfillFrom: "2026-09-01" })).good, true);
    assert.deepEqual(sync.calls, [TOKEN_A], "one sync for every range of the read");
    assert.deepEqual(await stored(), ["t-a 2026-12-03", "t-b 2026-12-05", "t-old 2026-11-03", "t-sep 2026-09-10"]);
  });
});
