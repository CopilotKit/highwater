/**
 * Ramp: the second SpendSource adapter (experimental: no live Ramp account has run it). Every Ramp answer here is a
 * fixture in the shape of Ramp's OpenAPI schema (docs.ramp.com/openapi/developer-api.json) with invented values, served
 * by a fake fetch by URL. The last describe runs a Ramp refund through the real collector into a real local Postgres
 * and checks that the dashboard's refund matching (0.8.5) pairs it with its charge.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { experimentalNotices } from "../src/app.ts";
import { parseConfig, checkEnv } from "../src/config/index.ts";
import { ramp, type RampOptions } from "../src/connectors/ramp/index.ts";
import { PERSONAL_REASON, type ClassifyOptions } from "../src/connectors/spend-source/classify.ts";
import type { CollectOutput } from "../src/connectors/types.ts";
import { connect, loadPersonalCharges, migrate, type Db } from "../src/db.ts";
import { personalByHolder } from "../src/dashboard/v2/model.ts";
import { ApiError } from "../src/http.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

type Json = Record<string, unknown>;
type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined };

const CLIENT_ID = "placeholder-ramp-client-id";
const CLIENT_SECRET = "placeholder-ramp-client-secret";
const SECRETS = { client_id_env: CLIENT_ID, client_secret_env: CLIENT_SECRET };
const WINDOW = { from: "2026-12-01", to: "2026-12-12", backfill: false };
const personal: ClassifyOptions["personal"] = { rules: [{ label: "drugstore", mcc: ["5912"], match: null }], allow: [] };
const AUTH = { client_id_env: "RAMP_CLIENT_ID", client_secret_env: "RAMP_CLIENT_SECRET", base_url_env: "RAMP_BASE_URL" };
const OPTIONS: RampOptions = { merchants: [{ match: "^vercel", card: null, service: "vercel", items: [] }, { match: "^openai", card: null, service: "openai", items: [] }], exclude: [], personal, auth: AUTH };

const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

interface FakeRamp {
  fetch: FetchLike;
  calls: Call[];
}

/**
 * A fake Ramp: the token endpoint and the four lists, on `host`. `token`: the token endpoint's answers in order (the last
 * repeats). `unauthorizedOnce`: list paths that answer 401 to their first call (an expired token mid-read).
 */
function fakeRamp(o: { host?: string; token?: { status: number; body: unknown }[]; unauthorizedOnce?: string[]; transactions?: unknown[] } = {}): FakeRamp {
  const host = o.host ?? "api.ramp.com";
  const tokens = o.token ?? [{ status: 200, body: { access_token: "placeholder-access-1", token_type: "Bearer", expires_in: 864000, scope: "transactions:read cards:read users:read" } }];
  const unauthorized = new Set(o.unauthorizedOnce ?? []);
  const calls: Call[] = [];
  let tokenCalls = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body });
    const u = new URL(url);
    if (u.host !== host) return respond(404, {});
    if (u.pathname === "/developer/v1/token") {
      const t = tokens[Math.min(tokenCalls++, tokens.length - 1)];
      return respond(t.status, t.body);
    }
    if (unauthorized.delete(u.pathname)) return respond(401, { error_v2: { error_code: "DEVELOPER_7001", message: "expired" } });
    if (u.pathname === "/developer/v1/transactions") {
      if (o.transactions) return respond(200, { data: o.transactions, page: { next: null } });
      // As Ramp: without state=ALL, declined transactions are not listed; page.next is the query asked with the next start.
      const page = fixture(u.searchParams.get("start") === "ramp-txn-0003" ? "ramp-transactions-2.json" : "ramp-transactions-1.json") as { data: { state: string }[]; page: { next: string | null } };
      if (u.searchParams.get("state") !== "ALL") page.data = page.data.filter((t) => t.state !== "DECLINED");
      if (page.page.next) {
        const next = new URL(url);
        next.searchParams.set("start", "ramp-txn-0003");
        page.page.next = next.toString();
      }
      return respond(200, page);
    }
    if (u.pathname === "/developer/v1/cards/physical") return respond(200, fixture("ramp-cards-physical.json"));
    if (u.pathname === "/developer/v1/cards/virtual") return respond(200, fixture("ramp-cards-virtual.json"));
    if (u.pathname === "/developer/v1/users") return respond(200, fixture("ramp-users.json"));
    return respond(404, {});
  };
  return { fetch: fetchImpl, calls };
}

async function collect(f: FakeRamp, o: Partial<RampOptions> = {}, secrets: Record<string, string> = SECRETS): Promise<{ out: CollectOutput; logs: Json[] }> {
  const logs: Json[] = [];
  const out = await ramp.collect!({ id: "ramp", options: { ...OPTIONS, ...o }, secrets, window: WINDOW, now: new Date("2026-12-12T20:00:00Z"), fetchImpl: f.fetch, log: (m) => logs.push(m) });
  return { out, logs };
}

describe("Ramp token exchange", () => {
  it("exchanges the client credentials (HTTP Basic) for a token with the three read scopes, and reads with it", async () => {
    const f = fakeRamp();
    await collect(f);
    const token = f.calls[0];
    assert.equal(token.url, "https://api.ramp.com/developer/v1/token");
    assert.equal(token.method, "POST");
    assert.equal(token.headers.Authorization, `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`);
    assert.equal(token.headers["Content-Type"], "application/x-www-form-urlencoded");
    const form = new URLSearchParams(token.body);
    assert.equal(form.get("grant_type"), "client_credentials");
    assert.deepEqual(form.get("scope")?.split(" ").sort(), ["cards:read", "transactions:read", "users:read"]);
    assert.ok(!token.body?.includes(CLIENT_SECRET), "the secret is in the Basic header only, not the form");
    const reads = f.calls.slice(1);
    assert.ok(reads.length >= 4);
    for (const c of reads) assert.equal(c.headers.Authorization, "Bearer placeholder-access-1", c.url);
    assert.equal(f.calls.filter((c) => c.url.endsWith("/developer/v1/token")).length, 1, "one token per read");
  });

  it("a refused token exchange fails the read loudly, naming the token endpoint, never the secret, and reads nothing", async () => {
    const f = fakeRamp({ token: [{ status: 401, body: { error: "invalid_client" } }] });
    const err = await collect(f).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ApiError, String(err));
    assert.equal(err.status, 401);
    assert.equal(err.path, "/developer/v1/token");
    assert.ok(!err.message.includes(CLIENT_SECRET) && !err.message.includes(CLIENT_ID), err.message);
    assert.equal(f.calls.length, 1, "no list is read without a token");
  });

  it("a token answer without an access token fails the read", async () => {
    const f = fakeRamp({ token: [{ status: 200, body: { token_type: "Bearer" } }] });
    await assert.rejects(collect(f), /ramp: no access token returned/);
  });

  it("a 401 mid-read gets a new token once and reads on; a refused refresh fails the read loudly", async () => {
    const ok = fakeRamp({
      token: [
        { status: 200, body: { access_token: "placeholder-access-1" } },
        { status: 200, body: { access_token: "placeholder-access-2" } },
      ],
      unauthorizedOnce: ["/developer/v1/transactions"],
    });
    const { out, logs } = await collect(ok);
    assert.ok(out.facts.length > 0);
    assert.equal(ok.calls.filter((c) => c.url.endsWith("/developer/v1/token")).length, 2);
    assert.equal(ok.calls.at(-1)!.headers.Authorization, "Bearer placeholder-access-2");
    assert.ok(logs.some((l) => l.event === "ramp_token_refreshed" && l.status === 401), JSON.stringify(logs));

    const refused = fakeRamp({
      token: [
        { status: 200, body: { access_token: "placeholder-access-1" } },
        { status: 400, body: { error: "invalid_client" } },
      ],
      unauthorizedOnce: ["/developer/v1/users"],
    });
    const err = await collect(refused).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ApiError, String(err));
    assert.equal(err.status, 400);
    assert.equal(err.path, "/developer/v1/token");
  });

  it("a second 401 with a fresh token is not retried again: the read fails", async () => {
    const f = fakeRamp();
    const always401: FetchLike = async (url, init) => (new URL(url).pathname === "/developer/v1/token" ? f.fetch(url, init) : respond(401, {}));
    const err = await collect({ fetch: always401, calls: f.calls }).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 401);
    assert.equal(f.calls.filter((c) => c.url.endsWith("/developer/v1/token")).length, 2, "one refresh, then fail");
  });

  it("other API errors fail the read loudly (no soft fallback for cards or users)", async () => {
    const f = fakeRamp();
    const forbidden: FetchLike = async (url, init) => (new URL(url).pathname === "/developer/v1/users" ? respond(403, {}) : f.fetch(url, init));
    const err = await collect({ fetch: forbidden, calls: f.calls }).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 403);
    assert.equal(err.path, "/developer/v1/users");
  });
});

describe("Ramp base URL", () => {
  it("RAMP_BASE_URL points every call at the sandbox host", async () => {
    const f = fakeRamp({ host: "demo-api.ramp.com" });
    await collect(f, {}, { ...SECRETS, base_url_env: "https://demo-api.ramp.com" });
    assert.ok(f.calls.length > 1);
    for (const c of f.calls) assert.equal(new URL(c.url).host, "demo-api.ramp.com", c.url);
  });

  it("refuses a base URL that is not https on a Ramp API host, before sending the credentials anywhere", async () => {
    for (const bad of ["http://demo-api.ramp.com", "https://ramp.example.com", "not a url", "https://api.ramp.com.example.com"]) {
      const f = fakeRamp();
      await assert.rejects(collect(f, {}, { ...SECRETS, base_url_env: bad }), /ramp: RAMP_BASE_URL must be https:\/\/api\.ramp\.com or https:\/\/demo-api\.ramp\.com/, bad);
      assert.equal(f.calls.length, 0, bad);
    }
  });
});

describe("Ramp pagination", () => {
  it("follows page.next until it is null, with page_size 100 and every state (declines included)", async () => {
    const f = fakeRamp();
    const { out } = await collect(f);
    const txs = f.calls.filter((c) => new URL(c.url).pathname === "/developer/v1/transactions");
    assert.equal(txs.length, 2);
    const first = new URL(txs[0].url);
    assert.equal(first.searchParams.get("page_size"), "100");
    assert.equal(first.searchParams.get("state"), "ALL");
    assert.equal(first.searchParams.get("from_date"), "2026-11-01T00:00:00Z", "30 days before the window: a swipe that posts inside it is read");
    assert.equal(new URL(txs[1].url).searchParams.get("start"), "ramp-txn-0003");
    assert.ok(out.paymentEvents.some((p) => p.externalId === "decline:ramp-txn-0004"), "the second page was read");
  });

  it("a page without its data list is a changed API, never 'no rows'", async () => {
    const f = fakeRamp();
    const broken: FetchLike = async (url, init) => (new URL(url).pathname === "/developer/v1/transactions" ? respond(200, { items: [], page: { next: null } }) : f.fetch(url, init));
    await assert.rejects(collect({ fetch: broken, calls: f.calls }), ApiError);
  });

  it("a list that never ends hits the page cap and throws instead of storing a partial read", async () => {
    const f = fakeRamp();
    const endless: FetchLike = async (url, init) => (new URL(url).pathname === "/developer/v1/users" ? respond(200, { data: [], page: { next: "https://api.ramp.com/developer/v1/users?page_size=100&start=more" } }) : f.fetch(url, init));
    const logs: Json[] = [];
    await assert.rejects(ramp.collect!({ id: "ramp", options: OPTIONS, secrets: SECRETS, window: WINDOW, now: new Date(), fetchImpl: endless, log: (m) => logs.push(m) }), ApiError);
    assert.ok(logs.some((l) => l.event === "page_cap_hit" && l.source === "ramp"), JSON.stringify(logs.filter((l) => l.event === "page_cap_hit")));
  });

  it("a next page on another host is refused (the bearer token is never sent off Ramp)", async () => {
    const f = fakeRamp();
    const elsewhere: FetchLike = async (url, init) => (new URL(url).pathname === "/developer/v1/users" ? respond(200, { data: [], page: { next: "https://attacker.example.com/developer/v1/users?start=x" } }) : f.fetch(url, init));
    await assert.rejects(collect({ fetch: elsewhere, calls: f.calls }), /ramp: a next page outside https:\/\/api\.ramp\.com/);
    assert.ok(!f.calls.some((c) => new URL(c.url).host === "attacker.example.com"));
  });
});

describe("Ramp transactions on the ledger", () => {
  it("usage: a settled purchase is a usage charge fact on its settlement day, in USD", async () => {
    const { out } = await collect(fakeRamp());
    assert.deepEqual(
      out.facts.map((f) => [f.service, f.date, f.kind, f.basis, f.net]),
      [["vercel", "2026-12-03", "usage", "charge", 120]],
    );
    assert.deepEqual((out.cardCharges ?? []).map((c) => [c.externalId, c.card, c.cardLast4, c.cardholder]), [["ramp-txn-0001", "Eng tools", "4242", "Ada Example"]]);
  });

  it("refund: a negative amount is a refund, kept negative; with a merchant rule it is a refund fact", async () => {
    const { out } = await collect(fakeRamp());
    const refund = out.held.find((h) => h.externalId === "ramp-txn-0003")!;
    assert.equal(refund.amount, -14.5);
    assert.equal(refund.reason, PERSONAL_REASON);
    const ruled = await collect(fakeRamp(), { merchants: [{ match: "^cvs", card: null, service: "pharmacy", items: [] }] });
    assert.deepEqual(
      ruled.out.facts.map((f) => [f.service, f.date, f.kind, f.net]),
      [["pharmacy", "2026-12-04", "usage", 14.5], ["pharmacy", "2026-12-08", "refund", -14.5]],
    );
  });

  it("decline: a DECLINED transaction is a declined payment event with the amount tried, why, and the card; never spend", async () => {
    const { out } = await collect(fakeRamp());
    assert.deepEqual(
      out.paymentEvents.map((p) => [p.externalId, p.vendor, p.type, p.amount, p.currency, p.attempted, p.reason, p.card, p.cardLast4, p.cardholder, p.seenAt.toISOString()]),
      [["decline:ramp-txn-0004", "openai", "declined", 250, "USD", true, "card limit reached", "Eng tools", "4242", "Ada Example", "2026-12-06T18:22:00.000Z"]],
    );
    assert.ok(!out.facts.some((f) => f.service === "openai"), "a decline is never a fact");
    assert.ok(!out.held.some((h) => h.externalId === "ramp-txn-0004"));
  });

  it("declines: false reads settled transactions only (no state=ALL) and writes no payment events", async () => {
    const f = fakeRamp();
    const { out, logs } = await collect(f, { declines: false });
    const tx = f.calls.find((c) => new URL(c.url).pathname === "/developer/v1/transactions")!;
    assert.equal(new URL(tx.url).searchParams.get("state"), null);
    assert.deepEqual(out.paymentEvents, []);
    assert.ok(logs.some((l) => l.event === "ramp_declines_skipped"));
  });

  it("non-USD: a charge settled in another currency is skipped and counted, never stored as dollars", async () => {
    const { out, logs } = await collect(fakeRamp(), { merchants: [{ match: "^example hosting", card: null, service: "hosting", items: [] }] });
    assert.ok(!out.facts.some((f) => f.service === "hosting"));
    assert.ok(!out.held.some((h) => h.externalId === "ramp-txn-0005"));
    const classified = logs.find((l) => l.event === "ramp_classified")!;
    assert.equal(classified.skipped_non_usd, 1);
    assert.equal(out.unreadable, 1, "the read is not complete");
  });

  it("a pending transaction is not a charge yet (cash basis: it counts when it settles)", async () => {
    const { out } = await collect(fakeRamp());
    assert.ok(!out.facts.some((f) => f.date === "2026-12-11"));
    assert.ok(!out.held.some((h) => h.externalId === "ramp-txn-0006"));
  });

  it("missing cardholder: a card Ramp names no holder for, on no card list, is held with an unknown holder", async () => {
    const { out, logs } = await collect(fakeRamp());
    const w = out.held.find((h) => h.externalId === "ramp-txn-0007")!;
    assert.deepEqual([w.card, w.cardLast4, w.cardholder, w.reason], ["ramp-vcard-0009", null, null, PERSONAL_REASON]);
    const holders = logs.find((l) => l.event === "ramp_cardholders")!;
    assert.equal(holders.unknown, 1, JSON.stringify(holders));
    assert.deepEqual(logs.find((l) => l.event === "ramp_classified")!.personal, { "Bea Example": 2, unknown: 1 });
  });

  it("cardholders: card_owners by last four wins over Ramp's user; the card's holder comes from /users", async () => {
    const { out } = await collect(fakeRamp(), { card_owners: { "5858": "Configured Person" } });
    assert.equal(out.held.find((h) => h.externalId === "ramp-txn-0002")!.cardholder, "Configured Person");
  });

  it("cards: active physical and virtual cards are listed; a terminated card is not", async () => {
    const { out } = await collect(fakeRamp());
    assert.deepEqual(out.cards.map((c) => [c.externalId, c.name]).sort(), [["ramp-card-0001", "Eng tools"], ["ramp-card-0002", "card ending 5858"], ["ramp-vcard-0003", "ramp-vcard-0003"]]);
  });

  it("raw records: transactions on their settlement day (else the day of the swipe), cards and users by id", async () => {
    const records = (await ramp.fetch!({ id: "ramp", options: OPTIONS, secrets: SECRETS, window: WINDOW, now: new Date(), fetchImpl: fakeRamp().fetch, log: () => {} })).records;
    const day = (key: string) => records.find((r) => r.kind === "ramp.transaction" && r.key === key)?.day;
    assert.equal(day("ramp-txn-0001"), "2026-12-03");
    assert.equal(day("ramp-txn-0004"), "2026-12-06");
    assert.equal(day("ramp-txn-0006"), "2026-12-11");
    assert.deepEqual([...new Set(records.map((r) => r.kind))].sort(), ["ramp.card", "ramp.transaction", "ramp.user"]);
  });

  it("logs: one ramp_read with counts and ms; never a credential or a token", async () => {
    const { logs } = await collect(fakeRamp());
    const read = logs.find((l) => l.event === "ramp_read")!;
    assert.deepEqual([read.from, read.to, read.transactions, read.cards, read.users], ["2026-12-01", "2026-12-12", 7, 4, 2]);
    assert.equal(typeof read.ms, "number");
    const all = JSON.stringify(logs);
    for (const s of [CLIENT_ID, CLIENT_SECRET, "placeholder-access-1"]) assert.ok(!all.includes(s), s);
  });

});

describe("Ramp config", () => {
  const yaml = `version: 1\norg: { name: X }\nconnectors:\n  cards: { type: ramp, merchants: [{ match: "^vercel", service: vercel }] }\nservices:\n  vercel: {}\n`;

  it("a ramp block parses with the env names RAMP_CLIENT_ID, RAMP_CLIENT_SECRET and the optional RAMP_BASE_URL", () => {
    const c = parseConfig(yaml);
    const k = c.connectors.find((x) => x.id === "cards")!;
    assert.equal(k.type, "ramp");
    assert.deepEqual(k.auth, AUTH);
  });

  it("the env check needs the client id and secret, not the base URL", () => {
    const c = parseConfig(yaml);
    const paths = (env: Record<string, string>) => checkEnv(c, { DATABASE_URL: "postgres://x/y_test", ...env }).map((i) => i.message);
    assert.deepEqual(paths({}).filter((m) => /RAMP/.test(m)).sort(), ["env var RAMP_CLIENT_ID is not set", "env var RAMP_CLIENT_SECRET is not set"]);
    assert.deepEqual(paths({ RAMP_CLIENT_ID: "x", RAMP_CLIENT_SECRET: "y" }).filter((m) => /RAMP/.test(m)), []);
  });

  it("is experimental: collect logs one connector_experimental line at startup when it is enabled, none when it is not", () => {
    const notices = experimentalNotices(parseConfig(yaml));
    assert.deepEqual(notices.map((n) => [n.event, n.connector, n.type]), [["connector_experimental", "cards", "ramp"]]);
    assert.match(String(notices[0].note), /needs testers/);
    assert.match(String(notices[0].note), /docs\/connectors\.md/);
    assert.deepEqual(experimentalNotices(parseConfig(yaml.replace("type: ramp,", "type: ramp, enabled: false,"))), []);
    assert.equal(ramp.describe.name, "Ramp (experimental)");
  });

  it("card_owners keys are a last four or a Ramp user id (a UUID)", () => {
    assert.doesNotThrow(() => parseConfig(yaml.replace("service: vercel }]", `service: vercel }], card_owners: { "4242": Ada } `)));
    assert.throws(() => parseConfig(yaml.replace("service: vercel }]", `service: vercel }], card_owners: { "cuuser_abc": Ada } `)), /card_owners/);
  });
});

/** A Ramp charge and its refund, collected for real into Postgres, pair off in the dashboard's personal-looking charges (0.8.5). */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("a Ramp refund pairs with its charge (end to end)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const CONFIG = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-01 }
connectors:
  cards:
    type: ramp
    auth: { client_id_env: TEST_RAMP_ID, client_secret_env: TEST_RAMP_SECRET }
    personal: { rules: [{ label: drugstore, mcc: ['5912'] }] }
`);
  const ENV = { DATABASE_URL: URL_ ?? "", TEST_RAMP_ID: CLIENT_ID, TEST_RAMP_SECRET: CLIENT_SECRET };

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => {
    await db?.end();
  });

  it("collect stores the charge and its refund; the refund matching removes the pair and keeps the unpaired charge", async () => {
    const logs: Json[] = [];
    const summary = await collectOnce({ config: CONFIG, db, env: ENV, now: new Date("2026-12-12T20:00:00Z"), fetchImpl: fakeRamp().fetch, log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(summary.sources.map((s) => [s.connector, s.state]), [["cards", "ok"]], JSON.stringify(logs.filter((l) => /fail|error/.test(String(l.event)))));
    const rows = await loadPersonalCharges(db, PERSONAL_REASON, "2026-12-01", "2026-12-31");
    assert.deepEqual(rows.map((r) => [r.id, r.day, r.amount, r.cardLast4, r.cardholder]), [
      ["ramp-txn-0002", "2026-12-04", 14.5, "5858", "Bea Example"],
      ["ramp-txn-0003", "2026-12-08", -14.5, "5858", "Bea Example"],
      ["ramp-txn-0007", "2026-12-09", 8.99, null, null],
    ]);
    const groups = personalByHolder(rows, { from: "2026-12-01", to: "2026-12-31" });
    assert.deepEqual(groups.map((g) => [g.holder, g.count, g.refunds, g.total, g.charges.map((c) => c.id)]), [["unknown (card ••ramp-vcard-0009)", 1, 0, 8.99, ["ramp-txn-0007"]]], "Bea's charge and its full refund cancel: her group leaves");
  });
});
