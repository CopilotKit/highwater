/**
* Plaid (EXPERIMENTAL, needs testers): a SpendSource read from the Plaid Transactions API (/transactions/sync). The
* fixtures copy the documented response shape with invented ids, names and amounts. No live Plaid account was used.
*/
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { experimentalNotices } from "../src/app.ts";
import { parseConfig } from "../src/config/index.ts";
import { normalizePlaid, plaid, PLAID_KINDS, type PlaidOptions } from "../src/connectors/plaid/index.ts";
import type { RawRecord } from "../src/connectors/types.ts";
import { personalByHolder } from "../src/dashboard/v2/model.ts";
import { ApiError } from "../src/http.ts";
import type { FetchLike } from "../src/types.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { fixture } from "./helpers.ts";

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

  it("is registered, configurable, and logs one experimental notice at startup when enabled", () => {
    const yaml = DASH_YAML.replace("connectors:\n", "connectors:\n  plaid-cards:\n    type: plaid\n    card_owners: { \"1001\": Robin Example, acct-example-card-eur-3003: Sam Example }\n    auth: { client_id_env: PLAID_CLIENT_ID, secret_env: PLAID_SECRET, environment_env: PLAID_ENV, access_tokens_env: PLAID_ACCESS_TOKENS }\n");
    const config = parseConfig(yaml);
    const notices = experimentalNotices(config);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].event, "connector_experimental");
    assert.equal(notices[0].connector, "plaid-cards");
    assert.equal(notices[0].type, "plaid");
    assert.match(String(notices[0].note), /needs testers/);
    const off = parseConfig(yaml.replace("    type: plaid\n", "    type: plaid\n    enabled: false\n"));
    assert.deepEqual(experimentalNotices(off), []);
  });
});
