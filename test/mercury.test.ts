/**
 * Mercury (EXPERIMENTAL, needs testers): a SpendSource read from the Mercury API (GET /cards, /users, /transactions).
 * The fixtures copy the documented response shape with invented ids, names and amounts. No live Mercury account was used.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { mercury, MERCURY_KINDS, normalizeMercury, type MercuryOptions } from "../src/connectors/mercury/index.ts";
import type { RawRecord } from "../src/connectors/types.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { personalByHolder } from "../src/dashboard/v2/model.ts";
import { ApiError } from "../src/http.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

const DB_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TOKEN = "secret-token:mercury-example-token-do-not-log";
const SECRETS = { token_env: TOKEN };
const WINDOW = { from: "2026-12-01", to: "2026-12-12", backfill: false };

const options = (over: Partial<MercuryOptions> = {}): MercuryOptions => ({
  merchants: [{ match: "vercel", card: null, service: "vercel", items: [] }],
  exclude: [],
  personal: { rules: [{ label: "drugstore", mcc: ["5912"], match: null }], allow: [] },
  card_owners: { "1001": "Sam Owner" },
  auth: { token_env: "MERCURY_API_TOKEN", environment: "production" },
  ...over,
});

const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

interface Call {
  url: URL;
  headers: Record<string, string>;
}

/** A fake Mercury: cards, users, and transactions in two pages (page.nextPage, then none); `extra` rows end the last page. */
function fakeMercury(o: { fail?: { status: number; body: unknown }; usersStatus?: number; extra?: Record<string, unknown>[] } = {}): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u, headers: init?.headers ?? {} });
    if (o.fail) return respond(o.fail.status, o.fail.body);
    if (u.pathname === "/api/v1/cards") return respond(200, fixture("mercury-cards.json"));
    if (u.pathname === "/api/v1/users") return o.usersStatus ? respond(o.usersStatus, { errors: { message: "Forbidden" } }) : respond(200, fixture("mercury-users.json"));
    if (u.pathname === "/api/v1/transactions") {
      if (u.searchParams.get("start_after") !== "txn-example-0003") return respond(200, fixture("mercury-transactions-page1.json"));
      const last = fixture("mercury-transactions-page2.json") as { transactions: unknown[]; page: unknown };
      return respond(200, { ...last, transactions: [...last.transactions, ...(o.extra ?? [])] });
    }
    return respond(404, {});
  };
  return { fetchImpl, calls };
}

async function read(over: { secrets?: Record<string, string>; options?: MercuryOptions; usersStatus?: number; extra?: Record<string, unknown>[] } = {}) {
  const logs: Record<string, unknown>[] = [];
  const fake = fakeMercury({ usersStatus: over.usersStatus, extra: over.extra });
  const out = await mercury.fetch!({ id: "mercury-cards", options: over.options ?? options(), secrets: over.secrets ?? SECRETS, window: WINDOW, now: new Date("2026-12-12T17:00:00Z"), fetchImpl: fake.fetchImpl, log: (m) => logs.push(m) });
  return { out, logs, calls: fake.calls };
}

const derive = (records: RawRecord[], o: MercuryOptions = options()) => {
  const logs: Record<string, unknown>[] = [];
  const out = mercury.derive!(records, { id: "mercury-cards", options: o, window: WINDOW, now: new Date("2026-12-12T17:00:00Z"), log: (m) => logs.push(m) });
  return { out, logs };
};

const charge = (records: RawRecord[], id: string) => normalizeMercury(records).charges.find((c) => c.id === id);

describe("mercury (experimental)", () => {
  it("pages GET /transactions by page.nextPage (start_after) from the window start to the window end, with the bearer token", async () => {
    const { out, calls } = await read();
    const txCalls = calls.filter((c) => c.url.pathname === "/api/v1/transactions");
    // postedEnd: the last instant of the window's last (UTC) day, so a backfill range never reads on to today.
    assert.deepEqual(
      txCalls.map((c) => [c.url.origin, c.url.searchParams.get("postedStart"), c.url.searchParams.get("postedEnd"), c.url.searchParams.get("limit"), c.url.searchParams.get("start_after")]),
      [
        ["https://api.mercury.com", "2026-12-01", "2026-12-12T23:59:59.999Z", "1000", null],
        ["https://api.mercury.com", "2026-12-01", "2026-12-12T23:59:59.999Z", "1000", "txn-example-0003"],
      ],
    );
    assert.ok(calls.every((c) => c.headers.Authorization === `Bearer ${TOKEN}`));
    assert.deepEqual(calls.map((c) => c.url.pathname).filter((p) => p !== "/api/v1/transactions"), ["/api/v1/cards", "/api/v1/users"]);
    const txs = out.records.filter((r) => r.kind === MERCURY_KINDS.transaction);
    assert.deepEqual(txs.map((r) => r.key).sort(), ["txn-example-0001", "txn-example-0002", "txn-example-0003", "txn-example-0004", "txn-example-0005", "txn-example-0006", "txn-example-0007", "txn-example-0008"]);
    assert.equal(txs.find((r) => r.key === "txn-example-0001")?.day, "2026-12-03", "stored on the posted day");
    assert.deepEqual(out.complete, [MERCURY_KINDS.transaction]);
  });

  it("a card purchase (creditCardTransaction, debitCardTransaction) is usage, in USD cents, on its posted day, with the MCC", async () => {
    const { out } = await read();
    assert.deepEqual(charge(out.records, "txn-example-0001"), { id: "txn-example-0001", kind: "usage", date: "2026-12-03", usd: { cents: 12000 }, descriptor: "VERCEL INC.", merchantName: "Vercel", mcc: "5734", cardId: "card-example-1001" });
    assert.deepEqual(charge(out.records, "txn-example-0002"), { id: "txn-example-0002", kind: "usage", date: "2026-12-02", usd: { cents: 1450 }, descriptor: "CVS/PHARMACY #0001", merchantName: "CVS", mcc: "5912", cardId: "card-example-2002" });
  });

  it("a card refund (creditCardCredit, debitCardCredit) is a refund: the cents as a positive amount; the ledger signs it", async () => {
    const { out } = await read();
    assert.deepEqual(charge(out.records, "txn-example-0004"), { id: "txn-example-0004", kind: "refund", date: "2026-12-04", usd: { cents: 2000 }, descriptor: "VERCEL INC.", merchantName: "Vercel", mcc: "5734", cardId: "card-example-1001" });
    assert.equal(charge(out.records, "txn-example-0005")?.kind, "refund");
    const { out: d } = derive(out.records);
    assert.deepEqual(d.facts.map((f) => [f.service, f.date, f.kind, f.net]), [["vercel", "2026-12-03", "usage", 120], ["vercel", "2026-12-04", "refund", -20]]);
  });

  it("a pending transaction is skipped until it posts", async () => {
    const { out } = await read();
    assert.equal(charge(out.records, "txn-example-0003")?.kind, null);
    const { out: d } = derive(out.records);
    assert.ok(!d.held.some((h) => h.externalId === "txn-example-0003") && !d.facts.some((f) => f.date === "2026-12-10"));
  });

  it("non-card transactions (ACH, wires, card fees) are not card charges", async () => {
    const { out } = await read();
    for (const id of ["txn-example-0006", "txn-example-0007", "txn-example-0008"]) assert.equal(charge(out.records, id)?.kind, null, id);
    const { out: d } = derive(out.records);
    const ids = [...d.held.map((h) => h.externalId), ...(d.cardCharges ?? []).map((c) => c.externalId)];
    assert.ok(!ids.some((id) => ["txn-example-0006", "txn-example-0007", "txn-example-0008"].includes(id)));
  });

  it("cards: nickname or last four, the limit from spendLimit, cancelled cards left out; holders from card_owners, else the Mercury user", async () => {
    const { out } = await read();
    const { out: d } = derive(out.records);
    assert.deepEqual(d.cards.map((c) => [c.externalId, c.name, c.limit, c.period, c.currency]), [["card-example-1001", "Infra card", 5000, "monthly", "USD"], ["card-example-2002", "card ending 2002", 1000, "daily", "USD"]]);
    assert.deepEqual((d.cardCharges ?? []).map((c) => [c.externalId, c.card, c.cardLast4, c.cardholder]), [["txn-example-0001", "Infra card", "1001", "Sam Owner"]]);
    assert.deepEqual(d.held.filter((h) => h.externalId === "txn-example-0002").map((h) => [h.cardLast4, h.cardholder]), [["2002", "Robin Example"]]);
    assert.deepEqual(d.paymentEvents, [], "Mercury lists no declines");
  });

  it("users the token cannot read (403): logged, and holders come from card_owners only", async () => {
    const { out, logs } = await read({ usersStatus: 403 });
    assert.ok(logs.some((l) => l.event === "mercury_users_unreadable" && l.status === 403));
    const { out: d } = derive(out.records);
    assert.deepEqual(d.held.filter((h) => h.externalId === "txn-example-0002").map((h) => h.cardholder), [null]);
  });

  it("any other API error on users (404) is logged and the read goes on; a 401 on users fails the read", async () => {
    const { out, logs } = await read({ usersStatus: 404 });
    assert.ok(logs.some((l) => l.event === "mercury_users_unreadable" && l.status === 404));
    assert.equal(out.records.filter((r) => r.kind === MERCURY_KINDS.transaction).length, 8, "cards and transactions are still read");
    await assert.rejects(read({ usersStatus: 401 }), (e: unknown) => e instanceof ApiError && e.status === 401);
  });

  it("an auth error (401) fails the read loudly; not retried; no token in the error or the logs", async () => {
    const logs: Record<string, unknown>[] = [];
    const fake = fakeMercury({ fail: { status: 401, body: { errors: { message: "Unauthorized" } } } });
    const err = await mercury.fetch!({ id: "mercury-cards", options: options(), secrets: SECRETS, window: WINDOW, now: new Date(), fetchImpl: fake.fetchImpl, log: (m) => logs.push(m) }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof ApiError, "an ApiError, so the run records the source as failed");
    assert.match(err.message, /mercury .*HTTP 401/);
    assert.equal(fake.calls.length, 1, "a 401 is not retried");
    assert.ok(!(err.message + JSON.stringify(logs)).includes(TOKEN), "token leaked");
  });

  it("no token is an error; a successful read logs no token, and counts card rows whose sign is not the documented guess", async () => {
    await assert.rejects(read({ secrets: { token_env: " " } }), /mercury: env var MERCURY_API_TOKEN is empty/);
    const { logs } = await read();
    assert.ok(!JSON.stringify(logs).includes(TOKEN));
    assert.ok(logs.some((l) => l.event === "mercury_read" && l.transactions === 8 && l.cards === 3 && l.users === 2 && l.sign_unexpected === 0 && l.credits_not_refund === 0));
    // postedStart/postedEnd filter on postedAt, so a pending (unposted) row is never in the read: no pending count.
    assert.ok(logs.filter((l) => l.event === "mercury_read").every((l) => !("pending" in l)));
  });

  it("a card credit with no merchant MCC and no refund link to a charge (a card payment, cashback) is not a refund, and is counted", async () => {
    const credit = (id: string, over: Record<string, unknown>) => ({ id, amount: 500.0, createdAt: "2026-12-10T10:00:00Z", postedAt: "2026-12-10T12:00:00Z", status: "sent", kind: "creditCardCredit", counterpartyName: "Mercury IO", bankDescription: "PAYMENT THANK YOU", cardId: "card-example-1001", merchant: null, relatedTransactions: [], ...over });
    const extra = [
      credit("txn-example-0101", {}),
      credit("txn-example-0102", { kind: "debitCardCredit", amount: -3.0, counterpartyName: "Cashback", bankDescription: "CASHBACK" }),
      credit("txn-example-0103", { relatedTransactions: [{ id: "txn-example-0001", accountId: "acct-example-credit", relationKind: "MerchantRefundToOriginalCharge", amount: -120.0 }] }),
      credit("txn-example-0104", { merchant: { categoryCode: "5734", category: "Software", currency: "USD", amount: 500 } }),
    ];
    const { out, logs } = await read({ extra });
    assert.equal(charge(out.records, "txn-example-0101")?.kind, null, "a credit with no merchant and no refund link is not a refund");
    assert.equal(charge(out.records, "txn-example-0102")?.kind, null);
    assert.equal(charge(out.records, "txn-example-0103")?.kind, "refund", "a MerchantRefundToOriginalCharge link is a refund");
    assert.equal(charge(out.records, "txn-example-0104")?.kind, "refund", "a credit with a merchant MCC is a refund");
    const r = logs.find((l) => l.event === "mercury_read");
    assert.equal(r?.credits_not_refund, 2);
    assert.equal(r?.sign_unexpected, 1, "the negative credit");
    const { out: d } = derive(out.records);
    assert.ok(!d.facts.some((f) => f.date === "2026-12-10"), "no refund fact lowers spend");
    assert.ok(!d.held.some((h) => ["txn-example-0101", "txn-example-0102"].includes(h.externalId)));
  });

  it("a card purchase kind with money coming in (the opposite sign) is never booked as spend: a refund with refund evidence, else skipped and counted", async () => {
    const back = (id: string, over: Record<string, unknown>) => ({ id, amount: 45.0, createdAt: "2026-12-11T10:00:00Z", postedAt: "2026-12-11T12:00:00Z", status: "sent", kind: "debitCardTransaction", counterpartyName: "Vercel", bankDescription: "VERCEL INC.", cardId: "card-example-1001", merchant: null, relatedTransactions: [], ...over });
    const extra = [
      back("txn-example-0301", { merchant: { categoryCode: "5734", category: "Software", currency: "USD", amount: 45 } }),
      back("txn-example-0302", { kind: "creditCardTransaction", relatedTransactions: [{ id: "txn-example-0001", accountId: "acct-example-credit", relationKind: "MerchantRefundToOriginalCharge", amount: -45.0 }] }),
      back("txn-example-0303", { counterpartyName: "Mercury IO", bankDescription: "ADJUSTMENT" }),
    ];
    const { out, logs } = await read({ extra });
    assert.deepEqual([charge(out.records, "txn-example-0301")?.kind, charge(out.records, "txn-example-0301")?.usd], ["refund", { cents: 4500 }], "a merchant MCC is refund evidence");
    assert.equal(charge(out.records, "txn-example-0302")?.kind, "refund", "a MerchantRefundToOriginalCharge link is refund evidence");
    assert.equal(charge(out.records, "txn-example-0303")?.kind, null, "no refund evidence: skipped, never spend");
    const r = logs.find((l) => l.event === "mercury_read");
    assert.equal(r?.sign_unexpected, 3);
    assert.equal(r?.purchases_sign_skipped, 1, "the purchase-kind row with the opposite sign and no refund evidence");
    const { out: d } = derive(out.records);
    assert.ok(!d.facts.some((f) => f.date === "2026-12-11" && f.kind === "usage"), JSON.stringify(d.facts.filter((f) => f.date === "2026-12-11")));
    assert.ok(!d.held.some((h) => h.externalId === "txn-example-0303"));
  });

  it("users: a changed response shape, a network failure and the page cap fail the read (only 403, 404 and 5xx are read as no users)", async () => {
    const base = fakeMercury().fetchImpl;
    const withUsers = (users: FetchLike): FetchLike => async (url, init) => (new URL(url).pathname === "/api/v1/users" ? users(url, init) : base(url, init));
    const readWith = (fetchImpl: FetchLike) => {
      const logs: Record<string, unknown>[] = [];
      const p = mercury.fetch!({ id: "mercury-cards", options: options(), secrets: SECRETS, window: WINDOW, now: new Date("2026-12-12T17:00:00Z"), fetchImpl, log: (m) => logs.push(m) });
      return { p, logs };
    };
    const shape = readWith(withUsers(async () => respond(200, { members: [] })));
    await assert.rejects(shape.p, (e: unknown) => e instanceof ApiError && e.status === 200 && /unexpected response shape/.test(e.message));
    assert.ok(!shape.logs.some((l) => l.event === "mercury_users_unreadable"));
    const network = readWith(withUsers(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }));
    await assert.rejects(network.p, (e: unknown) => e instanceof ApiError && e.status === null);
    assert.ok(!network.logs.some((l) => l.event === "mercury_users_unreadable"));
    let n = 0;
    const cap = readWith(withUsers(async () => respond(200, { users: [{ userId: `user-example-${++n}`, firstName: "A", lastName: "B" }], page: { nextPage: `user-example-${n}` } })));
    await assert.rejects(cap.p, (e: unknown) => e instanceof ApiError && /more than \d+ pages/.test(e.message));
    assert.ok(!cap.logs.some((l) => l.event === "mercury_users_unreadable"));
    const down = readWith(withUsers(async () => respond(503, {})));
    await assert.doesNotReject(down.p);
    assert.ok(down.logs.some((l) => l.event === "mercury_users_unreadable" && l.status === 503));
  });

  it("a missing amount and a fraction of a cent are unreadable (invalid_amounts), never non-USD or rounded", async () => {
    const usage = (id: string, amount: unknown) => ({ id, amount, createdAt: "2026-12-11T10:00:00Z", postedAt: "2026-12-11T12:00:00Z", status: "sent", kind: "debitCardTransaction", counterpartyName: "Vercel", bankDescription: "VERCEL INC.", cardId: "card-example-1001", merchant: { categoryCode: "5734" }, relatedTransactions: [] });
    const { out } = await read({ extra: [usage("txn-example-0201", null), usage("txn-example-0202", -10.005), usage("txn-example-0203", -1.1)] });
    assert.deepEqual(charge(out.records, "txn-example-0203")?.usd, { cents: 110 }, "float error is absorbed: 1.1 dollars is 110 cents");
    const { out: d, logs } = derive(out.records);
    const c = logs.find((l) => l.event === "mercury_classified");
    assert.equal(c?.skipped_non_usd, 0);
    assert.equal(c?.invalid_amounts, 2);
    assert.ok(d.unreadable > 0, "the read is incomplete, so stored days are not zeroed");
  });

  it("auth.environment: sandbox reads the Mercury sandbox host", async () => {
    const { calls } = await read({ options: options({ auth: { token_env: "MERCURY_API_TOKEN", environment: "sandbox" } }) });
    assert.ok(calls.every((c) => c.url.origin === "https://api-sandbox.mercury.com"));
  });

  it("end to end: a Mercury card refund pairs with its charge in the personal-looking charges (0.8.5 matching)", async () => {
    const { out } = await read();
    const toRows = (records: RawRecord[]) => {
      const { out: d } = derive(records);
      return d.held.map((h) => ({ id: h.externalId, day: h.date, merchant: h.merchant, amount: h.amount, card: h.card, cardLast4: h.cardLast4 ?? null, cardholder: h.cardholder ?? null, detail: h.detail ?? null }));
    };
    // The $14.50 drugstore charge (MCC 5912) and its refund are both held as personal-looking, on the same card and merchant.
    const rows = toRows(out.records);
    assert.deepEqual(rows.filter((r) => r.merchant.startsWith("CVS")).map((r) => [r.id, r.day, r.amount, r.cardLast4]), [["txn-example-0002", "2026-12-02", 14.5, "2002"], ["txn-example-0005", "2026-12-09", -14.5, "2002"]]);
    assert.deepEqual(personalByHolder(rows), [], "the full refund cancels its charge");
    // Without the refund, the charge is listed under its holder.
    const groups = personalByHolder(toRows(out.records.filter((r) => r.key !== "txn-example-0005")));
    assert.deepEqual(groups.map((g) => [g.holder, g.count, g.refunds, g.total]), [["Robin Example", 1, 0, 14.5]]);
  });

  it("is registered and configurable, enabled or not", () => {
    const yaml = DASH_YAML.replace("connectors:\n", "connectors:\n  mercury-cards:\n    type: mercury\n    card_owners: { \"1001\": Sam Owner, user-example-robin: Robin Example }\n    auth: { token_env: MERCURY_API_TOKEN }\n");
    const k = parseConfig(yaml).connectors.find((c) => c.id === "mercury-cards");
    assert.ok(k?.enabled && k.connector.describe.experimental?.includes("needs testers"));
    const off = parseConfig(yaml.replace("    type: mercury\n", "    type: mercury\n    enabled: false\n")).connectors.find((c) => c.id === "mercury-cards");
    assert.equal(off?.enabled, false);
  });
});

/** The experimental notice on a real collect: logged only when the source is read, not under --only or when not due. */
describe("mercury experimental notice on Postgres", { skip: !DB_URL ? "TEST_DATABASE_URL not set" : false }, () => {
  const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-09 }
connectors:
  depot: { type: depot, auth: { token_env: TEST_DEPOT }, price_per_minute: { default: 1 } }
  mercury-cards: { type: mercury, merchants: [{ match: vercel, service: depot }], auth: { token_env: TEST_MERCURY } }
services:
  depot: { name: Depot, category: ci, primary_connector: depot }
`);
  const env = { TEST_DEPOT: "placeholder", TEST_MERCURY: TOKEN };
  const mercuryFake = fakeMercury().fetchImpl;
  const fetchImpl: FetchLike = async (url, init) => (url.includes("depot.dev") ? respond(200, {}) : mercuryFake(url, init));
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(DB_URL!);
    db = connect(DB_URL!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  const collect = async (now: Date, only?: string[]) => {
    const logs: Record<string, unknown>[] = [];
    const s = await collectOnce({ config: CONFIG, db, env, now, fetchImpl, log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only });
    return { s, notices: logs.filter((l) => l.event === "connector_experimental") };
  };

  it("collect --only another source logs no notice; a read logs one; a not-due skip logs none", async () => {
    const other = await collect(new Date("2026-12-12T17:00:00Z"), ["depot"]);
    assert.deepEqual(other.notices, [], "mercury-cards is not read under --only depot");
    const first = await collect(new Date("2026-12-12T17:05:00Z"));
    assert.equal(first.s.sources.find((x) => x.connector === "mercury-cards")?.state, "ok");
    assert.deepEqual(first.notices.map((n) => [n.connector, n.type]), [["mercury-cards", "mercury"]]);
    assert.match(String(first.notices[0].note), /needs testers/);
    const notDue = await collect(new Date("2026-12-12T17:20:00Z"));
    assert.equal(notDue.s.sources.find((x) => x.connector === "mercury-cards")?.state, "skipped");
    assert.deepEqual(notDue.notices, [], "not due: not read, no notice");
  });
});
