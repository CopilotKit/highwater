import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { classifyCharge } from "../src/connectors/spend-source/classify.ts";
import { depot, toPlanFacts, type DepotOptions } from "../src/connectors/depot/index.ts";
import { keyLabel } from "../src/connectors/key-label.ts";
import { openai, type OpenAIOptions } from "../src/connectors/openai/index.ts";
import type { CollectContext } from "../src/connectors/types.ts";
import { connect, loadContributors, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { readExcluded } from "../src/dashboard/queries.ts";
import { collectOnce } from "../src/spend/run.ts";
import { countsTowardTotal } from "../src/spend/series.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * Finest vendor breakdowns: OpenAI API spend as a flat list of API keys (name + last-4 hint)
 * with model and line item inside each key, read from the Admin API; ChatGPT seat plans kept apart as card
 * charges of their own service; the Brex charges that pay OpenAI's API counted as payment only.
 * Fixtures are synthetic, shaped like the live responses (organization costs grouped by api_key_id and line_item).
 */

type Json = Record<string, unknown>;

function fakeOpenAI(calls: string[], extra?: (u: URL) => Json | null): FetchLike {
  return async (url) => {
    const u = new URL(url);
    calls.push(url);
    const body = extra?.(u) ?? route(u);
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

function route(u: URL): Json | null {
  if (u.hostname !== "api.openai.com") return null;
  if (u.pathname === "/v1/organization/projects") return fixture("openai-projects.json") as Json;
  const keys = u.pathname.match(/^\/v1\/organization\/projects\/([^/]+)\/api_keys$/);
  if (keys) return keys[1] === "proj_old" ? { object: "list", data: [], has_more: false } : (fixture(`openai-keys-${keys[1]}.json`) as Json);
  if (u.pathname === "/v1/organization/costs") return fixture(u.searchParams.get("page") ? "openai-spend-costs-2.json" : "openai-spend-costs-1.json") as Json;
  return null;
}

const OPTIONS: OpenAIOptions = { service: "openai", auth: { admin_key_env: "OPENAI_ADMIN_KEY" }, limits: { reviewed_at: null, reviewed_by: null, balance: null, auto_recharge: null } };

function ctx(fetchImpl: FetchLike, logs: Json[]): CollectContext<OpenAIOptions> {
  return { id: "openai", options: OPTIONS, secrets: { admin_key_env: "sk-admin-placeholder" }, window: { from: "2026-12-06", to: "2026-12-12", backfill: false }, now: new Date("2026-12-12T21:00:00Z"), fetchImpl, log: (m) => logs.push(m) };
}

describe("openai usage connector", () => {
  it("reads a 13-month backfill in spans of at most 180 days (one request over the whole range was HTTP 400 on 12/12)", async () => {
    const calls: string[] = [];
    const spans: number[] = [];
    // Answers like the API: more than 180 daily buckets in one request is a bad request.
    const fetchImpl: FetchLike = async (url) => {
      const u = new URL(url);
      calls.push(url);
      if (u.pathname !== "/v1/organization/costs") return { ok: true, status: 200, json: async () => route(u) ?? { data: [], has_more: false } };
      const days = (Number(u.searchParams.get("end_time")) - Number(u.searchParams.get("start_time"))) / 86400;
      spans.push(days);
      return days > 180 ? { ok: false, status: 400, json: async () => ({ error: { message: "range too large" } }) } : { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    };
    const c = { ...ctx(fetchImpl, []), window: { from: "2025-11-01", to: "2026-12-12", backfill: true } };
    const out = await openai.collect!(c);
    assert.equal(out.unreadable, 0);
    assert.deepEqual(spans, [180, 180, 47]);
  });

  it("reads daily cost as a flat list of API keys (name and last-4 hint), with model and line item inside each key", async () => {
    const calls: string[] = [];
    const logs: Json[] = [];
    const out = await openai.collect!(ctx(fakeOpenAI(calls), logs));
    assert.equal(out.unreadable, 0);
    // Keys are the roots; no project line items.
    assert.deepEqual(out.facts.map((f) => f.path.map((p) => p.kind)).filter((k, i, a) => a.findIndex((x) => x.join() === k.join()) === i), [["key", "sku", "other"]]);
    const roots = [...new Set(out.facts.map((f) => f.path[0].name))].sort();
    assert.deepEqual(roots, ["No API key (Playground, other)", "ci (…jkl)", "key_gone", "learning-rescoring (…def)"]);
    const ci = out.facts.filter((f) => f.path[0].id === "key_ci");
    assert.equal(ci.reduce((a, f) => a + f.net, 0), 22);
    assert.deepEqual(ci.map((f) => [f.date, f.path[1].name, f.path[2].name]).sort(), [
      ["2026-12-10", "gpt-5-mini-2025-08-07", "gpt-5-mini-2025-08-07, input"],
      ["2026-12-10", "gpt-5-mini-2025-08-07", "gpt-5-mini-2025-08-07, output"],
      ["2026-12-12", "gpt-5-mini-2025-08-07", "gpt-5-mini-2025-08-07, input"],
    ]);
    // The $0 result is skipped; amounts are USD; both cost pages are read, grouped by key and line item.
    assert.equal(out.facts.length, 6);
    assert.ok(out.facts.every((f) => f.currency === "USD" && f.list === f.net));
    const costCalls = calls.filter((c) => c.includes("/costs"));
    assert.equal(costCalls.length, 2);
    assert.deepEqual(new URL(costCalls[0]).searchParams.getAll("group_by"), ["api_key_id", "line_item"]);
    const read = logs.find((l) => l.event === "openai_derived")!;
    assert.equal(read.keys_with_spend, 4);
    assert.equal(read.keys_unnamed, 2);
  });

  it("names a key by its name and the last 4 characters of its redacted hint only", () => {
    assert.equal(keyLabel("ci", "sk-proj-ghi...jkl0", "key_ci"), "ci (…jkl0)");
    assert.equal(keyLabel("svc", "sk-svcacct-********************************************abcd", "k"), "svc (…abcd)");
    assert.equal(keyLabel("", null, "key_x"), "key_x");
  });

  it("sends ChatGPT plan charges to their own service and the rest of OpenAI's card charges to API spend", () => {
    const merchants = [
      { match: "^openai.*chatgpt", service: "openai-subscriptions", items: [{ match: ".", name: "ChatGPT subscriptions" }] },
      { match: "^openai", service: "openai", items: [{ match: ".", name: "API credits" }] },
    ];
    const plan = classifyCharge({ descriptor: "OPENAI *CHATGPT SUBSCR", merchantName: "OpenAI", mcc: "5734", cardName: "Engineering" }, { merchants, exclude: [] });
    assert.equal(plan.disposition === "service" && plan.service, "openai-subscriptions");
    const api = classifyCharge({ descriptor: "OPENAI", merchantName: "OpenAI", mcc: "5734", cardName: "Engineering" }, { merchants, exclude: [] });
    assert.equal(api.disposition === "service" && api.service, "openai");
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("openai and brex on Postgres: API keys and subscriptions apart, no double counting", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("counts OpenAI's API cost per key once; the card charges that buy API credits are payment only; ChatGPT plans count apart", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-06 }
connectors:
  openai: { type: openai, auth: { admin_key_env: TEST_OPENAI } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^openai.*chatgpt", service: openai-subscriptions, items: [{ match: ".", name: ChatGPT subscriptions }] }
      - { match: "^openai", service: openai, items: [{ match: ".", name: API credits }] }
services:
  openai: { name: OpenAI API, category: ai-api, cost_type: metered, primary_connector: openai, check_kinds: [key] }
  openai-subscriptions: { name: OpenAI subscriptions (ChatGPT), category: ai-tooling, cost_type: card, primary_connector: brex }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | null => {
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_eng", card_name: "Engineering", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return {
          items: [
            { id: "tx1", card_id: "card_eng", description: "OpenAI", amount: { amount: 10000, currency: "USD" }, posted_at_date: "2026-12-10", type: "PURCHASE", merchant: { raw_descriptor: "OPENAI", mcc: "5734" } },
            { id: "tx2", card_id: "card_eng", description: "OpenAI", amount: { amount: 30000, currency: "USD" }, posted_at_date: "2026-12-11", type: "PURCHASE", merchant: { raw_descriptor: "OPENAI *CHATGPT SUBSCR", mcc: "5734" } },
          ],
          next_cursor: null,
        };
      return null;
    };
    const logs: Json[] = [];
    const env = { TEST_OPENAI: "sk-admin-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeOpenAI([], brex), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { openai: "ok", brex: "ok" });

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-12-01");
    const total = (svc: string, counted: boolean) => facts.filter((f) => f.service === svc && countsTowardTotal(f, services.get(svc)) === counted).reduce((a, f) => a + f.net, 0);
    // API: the Admin API's cost per key (20 + 31.25 + 2.5), never plus the $100 card charge that bought credits.
    assert.ok(Math.abs(total("openai", true) - 53.75) < 1e-6, `counted ${total("openai", true)}`);
    assert.equal(total("openai", false), 100);
    // ChatGPT plans: their own service, counted, never merged into a key.
    assert.equal(total("openai-subscriptions", true), 300);
    const src = logs.find((l) => l.event === "spend_source" && l.connector === "brex")!;
    assert.deepEqual(src.payment_only, { openai: 1 });

    const nodes = (await loadContributors(db)).filter((c) => c.service === "openai");
    assert.equal(nodes.filter((c) => c.kind === "project").length, 0);
    const roots = nodes.filter((c) => c.parent == null && c.kind === "key").map((c) => `${c.kind}:${c.name}`).sort();
    assert.deepEqual(roots, ["key:No API key (Playground, other)", "key:ci (…jkl)", "key:key_gone", "key:learning-rescoring (…def)"]);
  });
});

describe("brex: one-time asset purchases are not running cost", () => {
  const o = {
    merchants: [{ match: "^spaceship\\.com", service: "spaceship", items: [] }],
    exclude: [
      { reason: "asset purchase", match: null, card: "^open\\.bot$", mcc: [], first: true },
      { reason: "asset purchase", match: "^spaceship\\.com", card: null, mcc: [], min_amount: 1000, first: true },
      { reason: "employee card", match: null, card: "employee card$", mcc: [] },
    ],
  };
  const id = (descriptor: string, amount: number, cardName: string) => ({ descriptor, merchantName: "Spaceship", mcc: "4816", cardName, amount });
  it("excludes a premium domain bought on the domain's card, or any single registrar charge of $1,000 or more", () => {
    assert.deepEqual(classifyCharge(id("SPACESHIP.COM* ER4YJO", 111111, "open.bot"), o), { disposition: "excluded", reason: "asset purchase" });
    assert.deepEqual(classifyCharge(id("SPACESHIP.COM* ER4YJO", 2588, "open.bot"), o), { disposition: "excluded", reason: "asset purchase" });
    assert.deepEqual(classifyCharge(id("SPACESHIP.COM* AB12CD", 1500, "Engineering"), o), { disposition: "excluded", reason: "asset purchase" });
  });
  it("keeps renewals as running cost, and other exclusions still lose to merchant rules", () => {
    assert.equal(classifyCharge(id("SPACESHIP.COM* AB12CD", 12.98, "Engineering"), o).disposition, "service");
    assert.equal(classifyCharge(id("SPACESHIP.COM* AB12CD", 12.98, "Alex employee card"), o).disposition, "service");
  });
  it("accepts `first` and `min_amount` on an exclude rule, and still refuses a rule with no condition but an amount", () => {
    const base = "version: 1\norg: { name: X, time_zone: UTC }\nconnectors:\n  brex: { type: brex, auth: { token_env: B }, exclude: [";
    const c = parseConfig(`${base}{ reason: asset purchase, match: "^spaceship", min_amount: 1000, first: true }] }\n`);
    const rule = (c.connectors[0].options as { exclude: { first: boolean; min_amount: number | null }[] }).exclude[0];
    assert.deepEqual([rule.first, rule.min_amount], [true, 1000]);
    assert.throws(() => parseConfig(`${base}{ reason: big, min_amount: 1000 }] }\n`), /needs at least one of match, card, mcc/);
  });
});

describe("depot: the bill is rebuilt from published prices, not runner minutes alone", () => {
  const o: DepotOptions = { service: "depot", price_per_minute: { default: 0.006 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: { name: "Startup plan", monthly: 200, included: { github_actions_minutes: 20000, build_minutes: 5000, storage_gb: 250 } }, auth: { token_env: "T" } };
  // A synthetic November as the usage series reports it (split evenly over 30 days):
  // GitHub Actions 18,000,000 billable s, container builds 1,800,000 billable s, 480 GB of cache a day.
  const days = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, "0")}`,
    githubActions: { billableSeconds: i === 29 ? 18000000 - 600000 * 29 : 600000 },
    containerBuilds: { billableSeconds: i === 29 ? 1800000 - 60000 * 29 : 60000 },
    storage: { layerCacheGb: 80, remoteBuildCacheGb: 400 },
  }));
  it("adds the plan fee, container builds and cache storage, less what the plan includes: November within 1% of a $2,940 card charge", () => {
    const { facts, unreadable } = toPlanFacts(days, o, "2026-11-01", "2026-11-30");
    assert.equal(unreadable, 0);
    const actions = (18000000 / 60) * 0.006;
    const builds = (1800000 / 60) * 0.04;
    const month = facts.reduce((a, f) => a + f.net, 0) + actions + builds;
    assert.ok(Math.abs(month - 2926) < 0.5, `month ${month}`);
    assert.ok(Math.abs(month - 2940) / 2940 < 0.01);
    // Allowances are credits on their own group, used up from the 1st: GitHub Actions minutes run out on day 2.
    const credits = facts.filter((f) => f.kind === "credit" && f.path[0].id === "github-actions");
    assert.deepEqual(credits.map((f) => f.date), ["2026-11-01", "2026-11-02"]);
    assert.ok(Math.abs(credits.reduce((a, f) => a + f.net, 0) + 120) < 1e-9);
    // The $200 fee is spread over November's 30 days, whole cents that add up to it.
    const plan = facts.filter((f) => f.path[0].id === "plan");
    assert.equal(plan.length, 30);
    assert.equal(Math.round(plan.reduce((a, f) => a + f.net, 0) * 100), 20_000);
  });
  it("uses up the allowance from the 1st even when the window starts mid-month", () => {
    const { facts } = toPlanFacts(days, o, "2026-11-10", "2026-11-12");
    assert.equal(facts.filter((f) => f.kind === "credit" && f.path[0].id !== "storage").length, 0);
    assert.deepEqual(facts.filter((f) => f.path[0].id === "plan").map((f) => f.date), ["2026-11-10", "2026-11-11", "2026-11-12"]);
  });
  it("describes Depot's line-item groups", () => {
    assert.deepEqual(depot.describe.kinds, ["repo", "project", "sku", "other"]);
  });
});

describe("depot collect: jobs, builds and the month's series together", () => {
  it("reads all three and logs net by group, with plan credits whose path is only their group", async () => {
    const o: DepotOptions = { service: "depot", price_per_minute: { default: 0.006 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: { name: "Startup plan", monthly: 200, included: { github_actions_minutes: 20000, build_minutes: 5000, storage_gb: 250 } }, auth: { token_env: "T" } };
    const fetchImpl: FetchLike = async (url) => {
      const body = url.endsWith("/ListGithubActionsUsageByJob")
        ? { jobs: [{ repository: "example/api", workflowName: "CI", workflowPath: ".github/workflows/ci.yml", jobName: "test", billableSeconds: 600000 }] }
        : url.endsWith("/ListContainerBuildUsageByProject")
          ? { projects: [{ projectId: "p1", projectName: "Example", billableSeconds: 60000 }] }
          : { periodStart: "2026-11-01T00:00:00Z", days: [{ date: "2026-11-01", githubActions: { billableSeconds: 600000 }, containerBuilds: { billableSeconds: 60000 }, storage: { layerCacheGb: 100, remoteBuildCacheGb: 200 } }] };
      return { ok: true, status: 200, json: async () => body };
    };
    const logs: Json[] = [];
    const out = await depot.collect!({ id: "depot", options: o, secrets: { token_env: "t" }, window: { from: "2026-11-01", to: "2026-11-01", backfill: true }, now: new Date("2026-11-02T00:00:00Z"), fetchImpl, log: (m) => logs.push(m) });
    assert.equal(out.unreadable, 0);
    const read = logs.find((l) => l.event === "depot_derived")!;
    assert.equal(read.repos, 1);
    // 10,000 runner minutes and 1,000 build minutes are inside the plan: both lines net to $0; storage 50 GB over; Nov 1's share of the $200 plan.
    assert.deepEqual(read.net_by_group, { "github-actions": 0, "container-builds": 0, storage: 0.33, plan: 6.67 });
  });
});

describe("excluded spend on Postgres: one Excluded row, never counted", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("a name pattern keeps matching line items out of every total; the Excluded row sums them with Brex's excluded charges", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-06, exclude_accounts: [RESCORING] }
connectors:
  openai: { type: openai, auth: { admin_key_env: TEST_OPENAI } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants: [{ match: "^openai", service: openai, items: [{ match: ".", name: API credits }] }]
    exclude: [{ reason: travel, mcc: ["4511"] }]
services:
  openai: { name: OpenAI API, category: ai-api, cost_type: metered, primary_connector: openai, check_kinds: [key] }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | null => {
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_eng", card_name: "Engineering", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return { items: [{ id: "tx9", card_id: "card_eng", description: "Airline", amount: { amount: 45000, currency: "USD" }, posted_at_date: "2026-12-09", type: "PURCHASE", merchant: { raw_descriptor: "EXAMPLE AIR", mcc: "4511" } }], next_cursor: null };
      return null;
    };
    const logs: Json[] = [];
    const env = { TEST_OPENAI: "sk-admin-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeOpenAI([], brex), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-12-01");
    const counted = facts.filter((f) => countsTowardTotal(f, services.get(f.service))).reduce((a, f) => a + f.net, 0);
    const excludedFacts = facts.filter((f) => f.connector === "openai/excluded").reduce((a, f) => a + f.net, 0);
    // learning-rescoring's $30 is out of the totals (20 + 1.25 + 2.5 remain, plus the No API key line's 0.5).
    assert.ok(Math.abs(counted - 23.75) < 1e-6, `counted ${counted}`);
    assert.equal(excludedFacts, 30);
    const x = await readExcluded(db, "2026-12-01", "2026-12-31");
    // The one Excluded row = every excluded fact + every card charge an exclude rule kept out.
    assert.equal(x.total, excludedFacts + 450);
    assert.deepEqual(x.reasons.map((r) => [r.reason, r.total, r.items.map((i) => i.name)]), [
      ["travel", 450, ["EXAMPLE AIR"]],
      ['Matches "RESCORING"', 30, ["learning-rescoring (…def)"]],
    ]);
    const omitted = logs.filter((l) => l.event === "line_item_excluded");
    assert.deepEqual(omitted.map((l) => [l.level, l.pattern, l.name, l.net]), [["debug", "RESCORING", "learning-rescoring (…def)", 30]]);
  });
});
