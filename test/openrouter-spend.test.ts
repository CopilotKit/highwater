import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { keyLabel } from "../src/connectors/key-label.ts";
import { openrouter, type OpenRouterOptions } from "../src/connectors/openrouter/index.ts";
import type { CollectContext } from "../src/connectors/types.ts";
import { connect, loadContributors, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import { countsTowardTotal } from "../src/spend/series.ts";
import { daySpans } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, keysFrom, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The OpenRouter usage connector, against synthetic fixtures shaped like the management API's responses
 * (GET /api/v1/keys, POST /api/v1/analytics/query): a flat list of API keys (name and the label's visible tail),
 * the model inside each key, and the Brex charges that buy credits counted as payment only.
 */

type Json = Record<string, unknown>;
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Json | null;
}

function fakeOpenRouter(calls: Call[], extra?: (u: URL) => Json | null, analytics: Json = fixture("openrouter-analytics.json") as Json): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body ? (JSON.parse(init.body) as Json) : null });
    let body: Json | null = extra?.(u) ?? null;
    if (!body && u.pathname === "/api/v1/keys") body = keysFrom(u, fixture("openrouter-keys.json")) as Json;
    if (!body && u.pathname === "/api/v1/credits") body = fixture("openrouter-credits.json") as Json;
    // Only the span that holds the fixture's days answers rows; other spans are empty.
    if (!body && u.pathname === "/api/v1/analytics/query") {
      const start = String((JSON.parse(init?.body ?? "{}") as { time_range?: { start?: string } }).time_range?.start ?? "");
      body = start >= "2026-12-01" ? analytics : { data: { data: [], metadata: { query_time_ms: 1, row_count: 0, truncated: false } } };
    }
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

const OPTIONS: OpenRouterOptions = { service: "openrouter", auth: { management_key_env: "OPENROUTER_MANAGEMENT_KEY" }, limits: { reviewed_at: null, reviewed_by: null, balance: null, org_limit: null, project_limits: [], auto_recharge: null } };

function ctx(fetchImpl: FetchLike, logs: Json[], from = "2026-12-06", to = "2026-12-12"): CollectContext<OpenRouterOptions> {
  return { id: "openrouter", options: OPTIONS, secrets: { management_key_env: "or-mgmt-placeholder" }, window: { from, to, backfill: false }, now: new Date("2026-12-12T21:00:00Z"), fetchImpl, log: (m) => logs.push(m) };
}

describe("openrouter usage connector", () => {
  it("reads daily credit spend as a flat list of API keys (name and label tail), with the model inside each key", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    assert.equal(typeof openrouter.collect, "function", "openrouter must be a usage connector (collect)");
    const out = await openrouter.collect!(ctx(fakeOpenRouter(calls), logs));

    const q = calls.filter((c) => c.url.endsWith("/api/v1/analytics/query"));
    assert.equal(q.length, 1);
    assert.equal(q[0].method, "POST");
    assert.equal(q[0].headers.Authorization, "Bearer or-mgmt-placeholder");
    assert.deepEqual(q[0].body?.dimensions, ["api_key_id", "model"]);
    assert.equal(q[0].body?.granularity, "day");
    assert.deepEqual(q[0].body?.time_range, { start: "2026-12-06T00:00:00Z", end: "2026-12-13T00:00:00Z" });
    assert.ok((q[0].body?.metrics as string[]).includes("credits_usage"));

    const lines = out.facts.map((f) => `${f.date} ${f.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} ${f.net.toFixed(2)}`).sort();
    assert.deepEqual(lines, [
      "2026-12-10 key:robin-learning-rescore (…123) > sku:anthropic/claude-sonnet-4.5 41.25",
      "2026-12-10 key:robin-learning-rescore (…123) > sku:openai/gpt-5-mini 3.50",
      "2026-12-11 key:No API key > sku:openai/gpt-5 1.10",
      "2026-12-11 key:deleted-batch-key > sku:deepseek/deepseek-v3.2 0.42",
      "2026-12-11 key:eval-harness (…456) > sku:google/gemini-3-pro 9.75",
    ]);
    // Keys found in the key list are identified by their hash; a deleted key keeps its name.
    const rescore = out.facts.find((f) => f.path[1].id === "anthropic/claude-sonnet-4.5")!;
    assert.equal(rescore.path[0].id, "or_hash_rescore");
    assert.equal(rescore.service, "openrouter");
    assert.equal(rescore.quantity, 812);
    assert.equal(rescore.unit, "Requests");
    // BYOK spend is paid to the provider, not to OpenRouter credits: not stored. The "n/a" amount is counted.
    assert.ok(!out.facts.some((f) => f.path[0].name.startsWith("docs-bot")));
    assert.equal(out.unreadable, 1);
    // Never the key itself; every fetch is logged with its window, rows and timing.
    assert.ok(!JSON.stringify(out.facts).includes("sk-or-v1"));
    const read = logs.find((l) => l.event === "openrouter_cost_read")!;
    assert.equal(read.rows, 7);
    assert.equal(logs.find((l) => l.event === "openrouter_derived")!.byok_usd, 2.5);
    assert.equal(typeof read.ms, "number");
    assert.ok(logs.some((l) => l.event === "openrouter_keys_read" && l.keys === 5));
    assert.ok(!JSON.stringify(logs).includes("or-mgmt-placeholder"));
  });

  it("cuts a backfill into 31-day spans on UTC midnights", async () => {
    const calls: Call[] = [];
    await openrouter.collect!(ctx(fakeOpenRouter(calls), [], "2026-10-01", "2026-12-12"));
    const ranges = calls.filter((c) => c.url.endsWith("/analytics/query")).map((c) => c.body?.time_range);
    assert.deepEqual(ranges, [
      { start: "2026-10-01T00:00:00Z", end: "2026-11-01T00:00:00Z" },
      { start: "2026-11-01T00:00:00Z", end: "2026-12-02T00:00:00Z" },
      { start: "2026-12-02T00:00:00Z", end: "2026-12-13T00:00:00Z" },
    ]);
    assert.deepEqual(daySpans("2026-10-01", "2026-10-03", 31), [{ from: "2026-10-01", to: "2026-10-03" }]);
  });

  it("fails the read when the analytics result was truncated (a partial read is never stored as whole)", async () => {
    const truncated = { data: { data: [], metadata: { query_time_ms: 1, row_count: 10000, truncated: true } } };
    await assert.rejects(openrouter.collect!(ctx(fakeOpenRouter([], undefined, truncated), [])), /truncated/);
  });

  it("names a key by the visible tail of its label", () => {
    assert.equal(keyLabel("ci", "sk-or-v1-abc...123", "h"), "ci (…123)");
    assert.equal(keyLabel("ci", "sk-proj-ghi...jkl0", "h"), "ci (…jkl0)");
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("openrouter and brex on Postgres: credits bought are payment, key usage is spend", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("counts OpenRouter key usage once; the Brex top-up that bought the credits is payment only", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-06 }
connectors:
  openrouter: { type: openrouter, auth: { management_key_env: TEST_OPENROUTER } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^openrouter", service: openrouter, items: [{ match: ".", name: Credits }] }
services:
  openrouter: { name: OpenRouter, category: ai-api, cost_type: metered, primary_connector: openrouter, check_kinds: [key] }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | null => {
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_ai", card_name: "AI APIs", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return { items: [{ id: "tx1", card_id: "card_ai", description: "OpenRouter", amount: { amount: 263800, currency: "USD" }, posted_at_date: "2026-12-10", type: "PURCHASE", merchant: { raw_descriptor: "OPENROUTER, INC", mcc: "5734" } }], next_cursor: null };
      return null;
    };
    const logs: Json[] = [];
    const env = { TEST_OPENROUTER: "or-mgmt-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeOpenRouter([], brex), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { openrouter: "ok", brex: "ok" });

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-12-01");
    const total = (counted: boolean) => facts.filter((f) => f.service === "openrouter" && countsTowardTotal(f, services.get("openrouter")) === counted).reduce((a, f) => a + f.net, 0);
    // Key usage 41.25 + 3.50 + 9.75 + 0.42 + 1.10, never plus the $2,638 top-up that bought the credits.
    assert.ok(Math.abs(total(true) - 56.02) < 0.001, `counted ${total(true)}`);
    assert.equal(total(false), 2638);
    const src = logs.find((l) => l.event === "spend_source" && l.connector === "brex")!;
    assert.deepEqual(src.payment_only, { openrouter: 1 });

    // A flat list of keys (no projects, no workspaces).
    const keys = (await loadContributors(db)).filter((c) => c.service === "openrouter" && c.kind === "key" && c.parent == null).map((c) => c.name).sort();
    assert.deepEqual(keys, ["robin-learning-rescore (…123)", "deleted-batch-key", "eval-harness (…456)", "No API key"].sort());
  });
});
