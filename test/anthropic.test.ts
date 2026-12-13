import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { anthropic, type AnthropicOptions } from "../src/connectors/anthropic/index.ts";
import { costSpans } from "../src/connectors/anthropic/spend.ts";
import { classifyCharge } from "../src/connectors/spend-source/classify.ts";
import type { CollectContext } from "../src/connectors/types.ts";
import { connect, loadContributors, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import { countsTowardTotal } from "../src/spend/series.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The Anthropic usage connector, against synthetic fixtures shaped like the Admin API's responses
 * (api_keys, workspaces, analytics/cost): per-key line items under their workspace, and the Brex charges
 * that pay Anthropic counted as payment only.
 */

type Json = Record<string, unknown>;

/** Serves the fixtures by path and cursor; records every request's URL and headers. */
function fakeAnthropic(calls: { url: string; headers: Record<string, string> }[], extra?: (u: URL) => Json | null): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    calls.push({ url, headers: init?.headers ?? {} });
    const body = extra?.(u) ?? route(u);
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

function route(u: URL): Json | null {
  if (u.pathname === "/v1/organizations/api_keys") return fixture(u.searchParams.get("after_id") ? "anthropic-api-keys-2.json" : "anthropic-api-keys.json") as Json;
  if (u.pathname === "/v1/organizations/analytics/cost") return fixture(u.searchParams.get("page") ? "anthropic-cost-2.json" : "anthropic-cost.json") as Json;
  return null;
}

const OPTIONS: AnthropicOptions = { service: "anthropic", auth: { admin_key_env: "ANTHROPIC_ADMIN_KEY" }, limits: { reviewed_at: null, reviewed_by: null, balance: null, org_limit: null, project_limits: [], auto_recharge: null } };

function ctx(fetchImpl: FetchLike, logs: Json[], from = "2026-12-06", to = "2026-12-12"): CollectContext<AnthropicOptions> {
  return { id: "anthropic", options: OPTIONS, secrets: { admin_key_env: "sk-ant-admin01-placeholder" }, window: { from, to, backfill: false }, now: new Date("2026-12-12T21:00:00Z"), fetchImpl, log: (m) => logs.push(m) };
}

describe("anthropic usage connector", () => {
  it("reads daily cost as a flat list of API keys (name and last-4 hint), with the model inside each key", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const logs: Json[] = [];
    assert.equal(typeof anthropic.collect, "function", "anthropic must be a usage connector (collect)");
    const out = await anthropic.collect!(ctx(fakeAnthropic(calls), logs));

    // Both pages of keys and of cost were read; the cost call carries the analytics beta and groups by key.
    const cost = calls.filter((c) => c.url.includes("/analytics/cost"));
    assert.equal(cost.length, 2);
    const q = new URL(cost[0].url).searchParams;
    assert.deepEqual(q.getAll("group_by[]"), ["api_key_id", "model"]);
    assert.equal(q.get("time_bucket_width"), "1d");
    assert.equal(q.get("starting_at"), "2026-12-06T00:00:00Z");
    assert.equal(q.get("ending_at"), "2026-12-13T00:00:00Z");
    assert.equal(cost[0].headers["anthropic-beta"], "analytics-usage-cost-2026-08-24");
    assert.ok(cost[0].headers["anthropic-version"]);
    assert.equal(new URL(cost[1].url).searchParams.get("page"), "page_V2mQ4dkt9HcbX3pLr");
    assert.equal(calls.filter((c) => c.url.includes("/api_keys")).length, 2);
    assert.equal(calls.filter((c) => c.url.includes("/workspaces")).length, 0);

    const names = out.facts.map((f) => `${f.date} ${f.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} ${f.net.toFixed(2)}`).sort();
    assert.deepEqual(names, [
  "2026-12-10 key:ci-evals (…xyAA) > sku:claude-sonnet-5-5 12.51",
  "2026-12-10 key:prod-agent (…igAA) > sku:claude-opus-5-5 412.80",
  "2026-12-11 key:No API key (Console, WIF) > sku:(no model) 2.00",
  "2026-12-11 key:personal-dev (…qqAA) > sku:claude-haiku-5-5 0.99",
]);
// Never more of a key than its last 4 characters.
assert.ok(!JSON.stringify(out.facts).includes("sk-ant-api03"));
    const opus = out.facts.find((f) => f.path[0].name === "prod-agent (…igAA)")!;
    assert.equal(opus.service, "anthropic");
    assert.equal(opus.list, 516);
    assert.ok(Math.abs(opus.discount - 103.2) < 1e-9);
    assert.equal(opus.quantity, 812);
    assert.equal(opus.path[0].id, "apikey_01AAAAAAAAAAAAAAAAAAAAAAAA");
    // The row with a null amount is not stored as $0: it makes the read incomplete.
    assert.equal(out.unreadable, 1);
    // Every fetch is logged with its window, rows and timing; the key never is.
    const read = logs.find((l) => l.event === "anthropic_cost_read")!;
    assert.equal(read.rows, 5);
    assert.equal(typeof read.ms, "number");
    assert.ok(!JSON.stringify(logs).includes("sk-ant-admin01"));
  });

  it("splits long windows into 31-day spans and starts no earlier than the API's floor", () => {
    assert.deepEqual(costSpans("2026-10-01", "2026-12-12"), [
      { from: "2026-10-01", to: "2026-10-31" },
      { from: "2026-11-01", to: "2026-12-01" },
      { from: "2026-12-02", to: "2026-12-12" },
    ]);
    assert.deepEqual(costSpans("2025-12-30", "2026-01-02"), [{ from: "2026-01-01", to: "2026-01-02" }]);
  });
});

describe("brex merchant rules by card", () => {
  const merchants = [
    { match: "^anthropic", card: "5858$", service: "anthropic-subscriptions", items: [{ match: ".", name: "Claude subscriptions" }] },
    { match: "^anthropic", card: null, service: "anthropic", items: [] },
  ];
  it("sends a plain ANTHROPIC charge on a seat card to the plans service, other cards to API spend", () => {
    const seat = classifyCharge({ descriptor: "ANTHROPIC", merchantName: "Anthropic", mcc: "5734", cardName: "5858" }, { merchants, exclude: [] });
    assert.deepEqual(seat, { disposition: "service", service: "anthropic-subscriptions", item: { kind: "sku", id: "Claude subscriptions", name: "Claude subscriptions" } });
    const api = classifyCharge({ descriptor: "ANTHROPIC", merchantName: "Anthropic", mcc: "5734", cardName: "Engineering" }, { merchants, exclude: [] });
    assert.equal(api.disposition === "service" && api.service, "anthropic");
  });
  it("accepts `card` on a merchant rule in the config", () => {
    const c = parseConfig(`
version: 1
org: { name: X, time_zone: UTC }
connectors:
  brex: { type: brex, auth: { token_env: B }, merchants: [{ match: "^anthropic", card: "5858$", service: anthropic-subscriptions }] }
services:
  anthropic-subscriptions: { name: Anthropic subscriptions, category: ai-tooling, cost_type: card, primary_connector: brex }
`);
    assert.equal((c.connectors[0].options as { merchants: { card: string | null }[] }).merchants[0].card, "5858$");
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("anthropic and brex on Postgres: no double counting", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("counts Anthropic's own cost once; the Brex charges that pay it are payment only; seat plans still count", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-06 }
connectors:
  anthropic: { type: anthropic, auth: { admin_key_env: TEST_ANTHROPIC } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^anthropic.*claude sub", service: anthropic-subscriptions, items: [{ match: ".", name: Claude subscriptions }] }
      - { match: "^anthropic", card: "5858$", service: anthropic-subscriptions, items: [{ match: ".", name: Claude subscriptions }] }
      - { match: "^anthropic", service: anthropic, items: [{ match: ".", name: API usage }] }
services:
  anthropic: { name: Anthropic, category: ai-api, cost_type: metered, primary_connector: anthropic, check_kinds: [key] }
  anthropic-subscriptions: { name: Anthropic subscriptions, category: ai-tooling, cost_type: card, primary_connector: brex }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | null => {
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_eng", card_name: "Engineering", status: "ACTIVE" }, { id: "card_seat", card_name: "5858", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return {
          items: [
            { id: "tx1", card_id: "card_eng", description: "Anthropic", amount: { amount: 50000, currency: "USD" }, posted_at_date: "2026-12-10", type: "PURCHASE", merchant: { raw_descriptor: "ANTHROPIC", mcc: "5734" } },
            { id: "tx2", card_id: "card_eng", description: "Anthropic", amount: { amount: 20000, currency: "USD" }, posted_at_date: "2026-12-11", type: "PURCHASE", merchant: { raw_descriptor: "ANTHROPIC CLAUDE SUB", mcc: "5734" } },
            { id: "tx3", card_id: "card_seat", description: "Anthropic", amount: { amount: 8712, currency: "USD" }, posted_at_date: "2026-12-11", type: "PURCHASE", merchant: { raw_descriptor: "ANTHROPIC", mcc: "5734" } },
          ],
          next_cursor: null,
        };
      return null;
    };
    const logs: Json[] = [];
    const env = { TEST_ANTHROPIC: "sk-ant-admin01-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeAnthropic([], brex), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { anthropic: "ok", brex: "ok" });

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-12-01");
    const total = (svc: string, counted: boolean) => facts.filter((f) => f.service === svc && countsTowardTotal(f, services.get(svc)) === counted).reduce((a, f) => a + f.net, 0);
    // Anthropic: its own cost (412.80 + 12.505 + 2.00 + 0.99), never plus the $500 card charge that paid it.
    assert.ok(Math.abs(total("anthropic", true) - 428.295) < 0.01, `counted ${total("anthropic", true)}`);
    assert.equal(total("anthropic", false), 500);
    // Seat plans: the CLAUDE SUB charge and the plain ANTHROPIC charge on the seat card both count.
    assert.ok(Math.abs(total("anthropic-subscriptions", true) - 287.12) < 0.01, `plans ${total("anthropic-subscriptions", true)}`);
    const src = logs.find((l) => l.event === "spend_source" && l.connector === "brex")!;
    assert.deepEqual(src.payment_only, { anthropic: 1 });

    // Line items carry key names under workspace names.
    const keys = (await loadContributors(db)).filter((c) => c.service === "anthropic" && c.kind === "key").map((c) => c.name).sort();
    assert.deepEqual(keys, ["No API key (Console, WIF)", "ci-evals (…xyAA)", "personal-dev (…qqAA)", "prod-agent (…igAA)"]);
  });
});
