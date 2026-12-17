import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aiKeysDigestLines } from "../src/app.ts";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import { collectAnthropic } from "../src/connectors/anthropic/monitor.ts";
import { ApiError } from "../src/http.ts";
import { evaluate } from "../src/levels.ts";
import { runOnce } from "../src/run.ts";
import { CaptureSink } from "../src/slack.ts";
import { MemoryState, type KvLike } from "../src/state.ts";
import { Level, type FetchLike, type Watch } from "../src/types.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, NOW, fixtureConfig, noSleep } from "./helpers.ts";

// Invented ids, names and emails only, shaped like the Admin API (platform.claude.com/docs, api/admin-api).
// NOW is Wed 2026-12-09 17:05 UTC. The cost export is refreshed through 16:00, so the windows end there.
const H = 3_600_000;
const REFRESHED = "2026-12-09T16:00:00Z";
const ANCHOR = Date.parse(REFRESHED);
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

const apiKey = (over: Record<string, unknown>) => ({
  type: "api_key",
  id: "apikey_fake",
  name: "fake",
  status: "active",
  created_at: "2026-10-01T00:00:00Z",
  created_by: null,
  expires_at: null,
  key_type: "legacy_workspace",
  partial_key_hint: "sk-ant-api03-Fak...e000",
  principal: null,
  scope: { type: "workspace", workspace_id: "wrkspc_fake" },
  ...over,
});

const KEYS_PAGE_1 = [
  apiKey({ id: "apikey_fake_old", name: "fake-batch-job", created_by: { type: "user", id: "user_fake_robin" } }),
  apiKey({ id: "apikey_fake_young", name: "fake-new-job", created_at: "2026-12-08T11:05:00Z", created_by: { type: "service_account", id: "svac_fake" } }),
  apiKey({ id: "apikey_fake_paused", name: "fake-paused-job", status: "inactive", created_by: { type: "user", id: "user_fake_alex" } }),
];
const KEYS_PAGE_2 = [
  apiKey({ id: "apikey_fake_archived", name: "fake-archived", status: "archived" }),
  apiKey({ id: "apikey_fake_idle", name: "fake-idle", created_by: { type: "user", id: "user_fake_gone" } }),
];
const USERS = [
  { type: "user", id: "user_fake_robin", email: "robin@example.com", name: "Robin Example", role: "developer", added_at: "2026-01-01T00:00:00Z" },
  { type: "user", id: "user_fake_alex", email: "alex@example.com", name: "Alex Example", role: "admin", added_at: "2026-01-01T00:00:00Z" },
];

/** Hourly cost rows for one key: `usd` each hour for `hours` hours from `from` (ms). Amounts are cents strings. */
function hourly(key: string | null, from: number, hours: number, usd: number) {
  return Array.from({ length: hours }, (_, i) => ({
    starting_at: iso(from + i * H),
    ending_at: iso(from + (i + 1) * H),
    group: { api_key_id: key },
    cost: { amount: (usd * 100).toFixed(6), list_amount: (usd * 100).toFixed(6), currency: "USD", requests: 3 },
  }));
}

const COST_ROWS = [
  // Old key: $0.50 an hour for the 6 days before the last 24 h, then $5 an hour: a real spike ($120 in 24 h).
  ...hourly("apikey_fake_old", ANCHOR - 7 * 24 * H, 6 * 24, 0.5),
  ...hourly("apikey_fake_old", ANCHOR - 24 * H, 24, 5),
  // Young key (made 30 h before NOW): $50 in its first 5 hours, then $100 over the last 24 h.
  ...hourly("apikey_fake_young", Date.parse("2026-12-08T11:00:00Z"), 5, 10),
  ...hourly("apikey_fake_young", ANCHOR - 24 * H, 24, 100 / 24),
  // Paused key: $2 an hour for 10 hours two days ago, then turned off.
  ...hourly("apikey_fake_paused", ANCHOR - 50 * H, 10, 2),
  // Older than 7 days: not in the 7 day figure.
  ...hourly("apikey_fake_paused", ANCHOR - 8 * 24 * H, 4, 100),
  // Usage with no API key (the Console): not a key.
  ...hourly(null, ANCHOR - 3 * H, 3, 7),
];

interface Fake {
  fetch: FetchLike;
  calls: { url: string; headers: Record<string, string> }[];
}

/** The Admin API by path. `fail` maps a path to an HTTP status; `body` overrides a path's body. */
function anthropicFetch(o: { fail?: Record<string, number>; body?: Record<string, unknown>; refreshed?: string | null } = {}): Fake {
  const calls: Fake["calls"] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const u = new URL(url);
    const status = o.fail?.[u.pathname];
    if (status) return { ok: false, status, json: async () => ({ type: "error", error: { type: "api_error", message: "fake failure" } }) };
    if (o.body && u.pathname in o.body) return { ok: true, status: 200, json: async () => o.body![u.pathname] };
    let body: unknown;
    if (u.pathname === "/v1/organizations/api_keys") {
      body = u.searchParams.get("after_id") === "apikey_fake_paused"
        ? { data: KEYS_PAGE_2, has_more: false, first_id: "apikey_fake_archived", last_id: "apikey_fake_idle" }
        : { data: KEYS_PAGE_1, has_more: true, first_id: "apikey_fake_old", last_id: "apikey_fake_paused" };
    } else if (u.pathname === "/v1/organizations/users") {
      body = { data: USERS, has_more: false, first_id: USERS[0].id, last_id: USERS[1].id };
    } else if (u.pathname === "/v1/organizations/analytics/cost") {
      const half = Math.floor(COST_ROWS.length / 2);
      const refreshed = o.refreshed === undefined ? REFRESHED : o.refreshed;
      body = u.searchParams.get("page") === "p2"
        ? { data: COST_ROWS.slice(half), has_more: false, next_page: null, data_refreshed_at: refreshed }
        : { data: COST_ROWS.slice(0, half), has_more: true, next_page: "p2", data_refreshed_at: refreshed };
    } else {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetch, calls };
}

const config = fixtureConfig();
const read = (f: Fake, log?: (m: Record<string, unknown>) => void) =>
  collectAnthropic({ fetchImpl: f.fetch, apiKey: "placeholder-anthropic-SECRET-3", now: NOW, owners: config.owners, log, sleep: noSleep });
const byId = (ws: Watch[]) => Object.fromEntries(ws.map((w) => [w.id, w]));
const near = (a: number | null, b: number, eps = 0.01) => assert.ok(a != null && Math.abs(a - b) < eps, `${a} != ${b}`);
const why = (e: ReturnType<typeof evaluate>) => e.reasons.map((r) => r.text).join("; ");
const ratio = (e: ReturnType<typeof evaluate>) => e.reasons.some((r) => /x the 7 day average/.test(r.text));

/** The fixture config with the anthropic connector as its only AI connector (the OpenAI and OpenRouter ones disabled). */
function anthropicOnly(): SpendConfig {
  const yaml = readFileSync(join(FIXTURES, "highwater.yaml"), "utf8").replace("connectors:\n", "connectors:\n  anthropic:\n    type: anthropic\n").replace("    type: openai\n", "    type: openai\n    enabled: false\n").replace("    type: openrouter\n", "    type: openrouter\n    enabled: false\n");
  return parseConfig(yaml);
}
const ENV = { ANTHROPIC_ADMIN_KEY: "placeholder-anthropic-SECRET-3", TEST_SLACK_WEBHOOK: "https://hooks.example.invalid/slack" };

describe("Anthropic runway monitor: one watch per API key from the Admin API", () => {
  it("discovers every key (all pages), skips archived keys, and reads 24 h and 7 day cost per key", async () => {
    const f = anthropicFetch();
    const r = await read(f);
    const w = byId(r.watches);
    assert.deepEqual(Object.keys(w).sort(), ["anthropic#key#apikey_fake_idle", "anthropic#key#apikey_fake_old", "anthropic#key#apikey_fake_paused", "anthropic#key#apikey_fake_young"]);
    const old = w["anthropic#key#apikey_fake_old"];
    assert.equal(old.platform, "anthropic");
    assert.equal(old.kind, "key");
    assert.equal(old.name, "fake-batch-job (…e000)");
    assert.equal(old.ref, "apikey_fake_old");
    near(old.spend24hUsd, 120);
    near(old.spend7dUsd, 6 * 24 * 0.5 + 120);
    assert.equal(old.limitUsd, null, "Console spend limits are not readable over the API");
    assert.equal(old.remainingUsd, null);
    assert.equal(old.disabled, false);
    assert.equal(old.createdAt?.toISOString(), "2026-10-01T00:00:00.000Z");
    assert.equal(old.owner, "Robin", "creator's email matched to a configured person");
    assert.equal(old.ownerSlackId, "U0ROBIN");
    near(w["anthropic#key#apikey_fake_young"].spend24hUsd, 100);
    near(w["anthropic#key#apikey_fake_young"].spend7dUsd, 150);
    assert.equal(w["anthropic#key#apikey_fake_young"].owner, "service account");
    const paused = w["anthropic#key#apikey_fake_paused"];
    assert.equal(paused.disabled, true, "inactive key");
    near(paused.spend24hUsd, 0);
    near(paused.spend7dUsd, 20, 0.01);
    assert.equal(paused.owner, "Alex");
    assert.equal(w["anthropic#key#apikey_fake_idle"].owner, null, "creator not in the users list");
    near(w["anthropic#key#apikey_fake_idle"].spend7dUsd, 0);

    const cost = f.calls.filter((c) => c.url.includes("/analytics/cost"));
    assert.equal(cost.length, 2, "follows next_page");
    const q = new URL(cost[0].url).searchParams;
    assert.equal(q.get("time_bucket_width"), "1h");
    assert.deepEqual(q.getAll("group_by[]"), ["api_key_id"]);
    assert.equal(cost[0].headers["anthropic-beta"], "analytics-usage-cost-2026-08-24");
    assert.ok(f.calls.every((c) => c.headers["x-api-key"] === "placeholder-anthropic-SECRET-3"));
    assert.equal(f.calls.filter((c) => c.url.includes("/api_keys")).length, 2, "both key pages");
  });

  it("an expired key is disabled too", async () => {
    const f = anthropicFetch({ body: { "/v1/organizations/api_keys": { data: [apiKey({ id: "apikey_fake_paused", name: "fake-expired", status: "expired" })], has_more: false } } });
    const w = byId((await read(f)).watches);
    assert.equal(w["anthropic#key#apikey_fake_paused"].disabled, true);
  });

  it("notes how far the cost export lags, and measures windows up to its watermark", async () => {
    const r = await read(anthropicFetch({ refreshed: "2026-12-09T13:00:00Z" }));
    const old = byId(r.watches)["anthropic#key#apikey_fake_old"];
    // Window [12-08 13:00, 12-09 13:00): 3 hours at $0.50 and 21 hours at $5.
    near(old.spend24hUsd, 3 * 0.5 + 21 * 5);
    assert.ok(old.notes.some((n) => /cost data lags about 4 h/.test(n)), JSON.stringify(old.notes));
  });

  it("a users read that fails leaves creators unnamed, is logged, and the read goes on", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await read(anthropicFetch({ fail: { "/v1/organizations/users": 403 } }), (m) => logs.push(m));
    assert.equal(r.watches.length, 4);
    assert.equal(byId(r.watches)["anthropic#key#apikey_fake_old"].owner, null);
    assert.ok(logs.some((l) => l.event === "anthropic_users_unavailable"), JSON.stringify(logs));
  });
});

describe("Anthropic keys through evaluate: the alerts the stub never raised", () => {
  it("a disabled key is not CRITICAL for spend from before it was disabled (the API gives no disabled time)", async () => {
    const w = byId((await read(anthropicFetch())).watches)["anthropic#key#apikey_fake_paused"];
    assert.equal(w.disabledAt, undefined);
    const e = evaluate(w, NOW);
    assert.ok(!e.reasons.some((r) => /disabled/.test(r.text)), why(e));
  });

  it("a disabled key still spending after highwater first saw it disabled is CRITICAL", async () => {
    const w = byId((await read(anthropicFetch())).watches)["anthropic#key#apikey_fake_paused"];
    // As the runner sets it (disabled-keys.ts): first seen disabled at 10:05, and $3 spent from 12:00.
    const e = evaluate({ ...w, disabledAt: new Date("2026-12-09T10:05:00Z"), disabledAtFrom: "first_seen", hourlySpend: [...w.hourlySpend!, { startMs: Date.parse("2026-12-09T12:00:00Z"), usd: 3 }] }, NOW);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.reasons.some((r) => r.text === "key is disabled but spent $3.00 since it was first seen disabled 7.0 h ago"), why(e));
  });

  it("an old key with a real spike is URGENT on the 24 h vs 7 day ratio", async () => {
    const e = evaluate(byId((await read(anthropicFetch())).watches)["anthropic#key#apikey_fake_old"], NOW);
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(ratio(e), why(e));
  });

  it("a key under 48 h old gets no spike ratio (the shared young-key rule, from created_at)", async () => {
    const w = byId((await read(anthropicFetch())).watches)["anthropic#key#apikey_fake_young"];
    assert.equal(w.createdAt?.toISOString(), "2026-12-08T11:05:00.000Z");
    const e = evaluate(w, NOW);
    assert.equal(e.level, Level.OK, why(e));
    assert.ok(!ratio(e), why(e));
    assert.ok(e.reasons.some((r) => r.text === "key is under 48 h old: no spike ratio"), why(e));
  });
});

describe("Anthropic: an API error is a failed read, never an empty list", () => {
  for (const path of ["/v1/organizations/api_keys", "/v1/organizations/analytics/cost"]) {
    it(`HTTP 500 on ${path} rejects`, async () => {
      await assert.rejects(read(anthropicFetch({ fail: { [path]: 500 } })), (e: unknown) => e instanceof ApiError && /HTTP 500/.test(e.message));
    });
  }

  it("an unexpected response shape rejects", async () => {
    await assert.rejects(read(anthropicFetch({ body: { "/v1/organizations/analytics/cost": { rows: [] } } })), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
  });

  it("runOnce: the failure is a failed provider (the same event and streak as the others)", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await runOnce({ now: NOW, fetchImpl: anthropicFetch({ fail: { "/v1/organizations/api_keys": 500 } }).fetch, secrets: { anthropic: "placeholder-anthropic-SECRET-3" }, config, state: new MemoryState(), sink: new CaptureSink(), log: (m) => logs.push(m), sleep: noSleep });
    assert.equal(r.status.find((s) => s.platform === "anthropic")!.state, "failed");
    assert.ok(logs.some((l) => l.event === "provider_failed" && l.platform === "anthropic"), JSON.stringify(logs));
    assert.equal(r.good, false);
    assert.ok(!JSON.stringify(logs).includes("SECRET"));
  });

  it("digest: a failed read names Anthropic as not read", async () => {
    const logs: Record<string, unknown>[] = [];
    const kv: KvLike = { get: async () => null, put: async () => {} };
    const lines = await aiKeysDigestLines({ config: anthropicOnly(), env: ENV, kv, now: NOW, fetchImpl: anthropicFetch({ fail: { "/v1/organizations/api_keys": 500 } }).fetch, sleep: noSleep, log: (m) => logs.push(m) });
    assert.deepEqual(lines, ["AI keys: not read: Anthropic"]);
    assert.ok(logs.some((l) => l.event === "ai_keys_provider_failed" && l.platform === "anthropic"));
  });
});

describe("Anthropic in the runway run and the digest's AI keys line", () => {
  it("runOnce reads Anthropic as a real provider, alerts on its keys, and counts it as a good read", async () => {
    const sink = new CaptureSink();
    const r = await runOnce({ now: NOW, fetchImpl: anthropicFetch().fetch, secrets: { anthropic: "placeholder-anthropic-SECRET-3" }, config, state: new MemoryState(), sink, log: () => {}, sleep: noSleep });
    assert.equal(r.status.find((s) => s.platform === "anthropic")!.state, "ok");
    assert.equal(r.good, true);
    // The paused key's spend is from before highwater first saw it disabled: no alert (disabled-key.test.ts).
    assert.ok(!sink.messages.some((m) => m.text.includes("fake-paused-job")), JSON.stringify(sink.messages.map((m) => m.text.split("\n")[0])));
    assert.ok(sink.messages.some((m) => m.text.startsWith("*URGENT*") && m.text.includes("fake-batch-job")));
  });

  it("the AI keys digest line lists Anthropic keys like the others", async () => {
    const kv: KvLike = { get: async () => null, put: async () => {} };
    const lines = await aiKeysDigestLines({ config: anthropicOnly(), env: ENV, kv, now: NOW, fetchImpl: anthropicFetch().fetch, sleep: noSleep, log: () => {} });
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /^AI keys at WARN or above \(1 of 4\): URGENT Anthropic "fake-batch-job \(…e000\)"/);
  });
});
