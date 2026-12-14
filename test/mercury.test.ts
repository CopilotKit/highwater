/**
 * Mercury (EXPERIMENTAL, needs testers): a SpendSource read from the Mercury API (GET /cards, /users, /transactions).
 * The fixtures copy the documented response shape with invented ids, names and amounts. No live Mercury account was used.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { experimentalNotices } from "../src/app.ts";
import { parseConfig } from "../src/config/index.ts";
import { mercury, MERCURY_KINDS, normalizeMercury, type MercuryOptions } from "../src/connectors/mercury/index.ts";
import type { RawRecord } from "../src/connectors/types.ts";
import { personalByHolder } from "../src/dashboard/v2/model.ts";
import { ApiError } from "../src/http.ts";
import type { FetchLike } from "../src/types.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { fixture } from "./helpers.ts";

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

/** A fake Mercury: cards, users, and transactions in two pages (page.nextPage, then none). */
function fakeMercury(o: { fail?: { status: number; body: unknown }; usersStatus?: number } = {}): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u, headers: init?.headers ?? {} });
    if (o.fail) return respond(o.fail.status, o.fail.body);
    if (u.pathname === "/api/v1/cards") return respond(200, fixture("mercury-cards.json"));
    if (u.pathname === "/api/v1/users") return o.usersStatus ? respond(o.usersStatus, { errors: { message: "Forbidden" } }) : respond(200, fixture("mercury-users.json"));
    if (u.pathname === "/api/v1/transactions") return respond(200, fixture(u.searchParams.get("start_after") === "txn-example-0003" ? "mercury-transactions-page2.json" : "mercury-transactions-page1.json"));
    return respond(404, {});
  };
  return { fetchImpl, calls };
}

async function read(over: { secrets?: Record<string, string>; options?: MercuryOptions; usersStatus?: number } = {}) {
  const logs: Record<string, unknown>[] = [];
  const fake = fakeMercury({ usersStatus: over.usersStatus });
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
  it("pages GET /transactions by page.nextPage (start_after) from the window start, with the bearer token", async () => {
    const { out, calls } = await read();
    const txCalls = calls.filter((c) => c.url.pathname === "/api/v1/transactions");
    assert.deepEqual(
      txCalls.map((c) => [c.url.origin, c.url.searchParams.get("postedStart"), c.url.searchParams.get("limit"), c.url.searchParams.get("start_after")]),
      [
        ["https://api.mercury.com", "2026-12-01", "1000", null],
        ["https://api.mercury.com", "2026-12-01", "1000", "txn-example-0003"],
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
    assert.ok(logs.some((l) => l.event === "mercury_read" && l.transactions === 8 && l.pending === 1 && l.cards === 3 && l.users === 2 && l.sign_unexpected === 0));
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

  it("is registered, configurable, and logs one experimental notice at startup when enabled", () => {
    const yaml = DASH_YAML.replace("connectors:\n", "connectors:\n  mercury-cards:\n    type: mercury\n    card_owners: { \"1001\": Sam Owner, user-example-robin: Robin Example }\n    auth: { token_env: MERCURY_API_TOKEN }\n");
    const config = parseConfig(yaml);
    const notices = experimentalNotices(config).filter((n) => n.type === "mercury");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].event, "connector_experimental");
    assert.equal(notices[0].connector, "mercury-cards");
    assert.match(String(notices[0].note), /needs testers/);
    const off = parseConfig(yaml.replace("    type: mercury\n", "    type: mercury\n    enabled: false\n"));
    assert.deepEqual(experimentalNotices(off).filter((n) => n.type === "mercury"), []);
  });
});
