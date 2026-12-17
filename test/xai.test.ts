import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { aiKeysDigestLines } from "../src/app.ts";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import { connectorFor } from "../src/connectors/registry.ts";
import type { CollectContext, Connector, MonitorResult } from "../src/connectors/types.ts";
import { ApiError } from "../src/http.ts";
import { evaluate } from "../src/levels.ts";
import { runOnce } from "../src/run.ts";
import { CaptureSink } from "../src/slack.ts";
import { MemoryState, type KvLike } from "../src/state.ts";
import { Level, type FetchLike, type Watch } from "../src/types.ts";
import { FIXTURES, NOW, fixtureConfig, noSleep } from "./helpers.ts";

/**
 * The xAI connector through its real code (registry -> monitor, fetch, derive) against a fake management API shaped
 * like docs.x.ai (Management API: auth and billing). Invented team, key ids, names and amounts only.
 * NOW is Wed 2026-12-09 17:05 UTC.
 */
const H = 3_600_000;
const TEAM = "team-fake-0001";
const HOST = "management-api.x.ai";
/** The first hour bucket of the last 24 h before NOW (buckets 2026-12-08 18:00 to 2026-12-09 17:00). */
const LAST24 = Date.parse("2026-12-08T18:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

const key = (over: Record<string, unknown>) => ({
  redactedApiKey: "xai-...e000",
  userId: "user-fake",
  name: "fake",
  createTime: "2026-10-01T00:00:00Z",
  modifyTime: "2026-10-01T00:00:00Z",
  teamId: TEAM,
  apiKeyId: "key-fake",
  disabled: false,
  expireTime: null,
  qps: 10,
  qpm: 600,
  tpm: "1000000",
  aclStrings: ["api-key:model:*"],
  ...over,
});

const KEYS_PAGE_1 = [
  key({ apiKeyId: "key-fake-old", name: "fake-batch-job", userId: "user-fake-robin" }),
  key({ apiKeyId: "key-fake-young", name: "fake-new-job", createTime: "2026-12-08T11:05:00Z" }),
];
const KEYS_PAGE_2 = [
  // The API's own example sends `disabled` as a string.
  key({ apiKeyId: "key-fake-paused", name: "fake-paused-job", disabled: "true" }),
  key({ apiKeyId: "key-fake-idle", name: "fake-idle", redactedApiKey: "xai-...f111" }),
];

/** One hourly series: `usd` each hour for `hours` hours from `from` (ms). */
function hourly(from: number, hours: number, usd: number) {
  return Array.from({ length: hours }, (_, i) => ({ timestamp: iso(from + i * H), values: [usd] }));
}

const HOURLY = [
  // Old key: $0.50 an hour for the 6 days before the last 24 h, then $5 an hour: a real spike ($120 in 24 h).
  { group: ["key-fake-old"], groupLabels: ["fake-batch-job"], dataPoints: [...hourly(LAST24 - 6 * 24 * H, 6 * 24, 0.5), ...hourly(LAST24, 24, 5)] },
  // Young key (made 30 h before NOW): $50 in its first 5 hours, then $100 over the last 24 h.
  { group: ["key-fake-young"], groupLabels: ["fake-new-job"], dataPoints: [...hourly(Date.parse("2026-12-08T11:00:00Z"), 5, 10), ...hourly(LAST24, 24, 100 / 24)] },
  // Paused key: $2 an hour for 10 hours two days ago, and $100 an hour in November (outside every window).
  { group: ["key-fake-paused"], groupLabels: ["fake-paused-job"], dataPoints: [...hourly(Date.parse("2026-11-29T00:00:00Z"), 4, 100), ...hourly(Date.parse("2026-12-07T15:00:00Z"), 10, 2)] },
  // Spend with no API key (the console): in the totals, not a key.
  { group: [""], groupLabels: [""], dataPoints: hourly(Date.parse("2026-12-09T15:00:00Z"), 3, 7) },
];

/** Daily series by key and description. One timestamp uses the docs' "YYYY-MM-DD HH:MM:SS" form. */
const DAILY = [
  { group: ["key-fake-old", "grok-4 input tokens"], groupLabels: ["fake-batch-job", "grok-4 input tokens"], dataPoints: [{ timestamp: "2026-12-10T00:00:00Z", values: [12.5] }, { timestamp: "2026-12-11 00:00:00", values: [3.25] }] },
  { group: ["key-fake-old", "grok-4 output tokens"], groupLabels: ["fake-batch-job", "grok-4 output tokens"], dataPoints: [{ timestamp: "2026-12-10T00:00:00Z", values: [7.75] }, { timestamp: "2026-12-11T00:00:00Z", values: [0] }] },
  { group: ["key-fake-gone", "grok-3-mini input tokens"], groupLabels: ["", "grok-3-mini input tokens"], dataPoints: [{ timestamp: "2026-12-11T00:00:00Z", values: [0.42] }] },
  { group: ["", "grok-4 input tokens"], groupLabels: ["", "grok-4 input tokens"], dataPoints: [{ timestamp: "2026-12-11T00:00:00Z", values: [1.1] }] },
];

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: { analyticsRequest?: Record<string, unknown> } | null;
}

interface Fake {
  fetch: FetchLike;
  calls: Call[];
}

/** The management API by path. `fail` maps a path to an HTTP status; `body` overrides a path's body. */
function xaiFetch(o: { fail?: Record<string, number>; body?: Record<string, unknown>; limitReached?: boolean } = {}): Fake {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = init?.body ? (JSON.parse(init.body) as Call["body"]) : null;
    calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body });
    const u = new URL(url);
    if (u.host !== HOST) return { ok: false, status: 404, json: async () => ({}) };
    const status = o.fail?.[u.pathname];
    if (status) return { ok: false, status, json: async () => ({ code: "fake", error: "fake failure" }) };
    if (o.body && u.pathname in o.body) return { ok: true, status: 200, json: async () => o.body![u.pathname] };
    let out: unknown;
    if (u.pathname === "/auth/management-keys/validation") {
      out = { apiKeyId: "mgmt-fake", teamId: TEAM, scope: "SCOPE_TEAM", scopeId: TEAM, ownerUserId: "user-fake", name: "fake-mgmt", acls: [] };
    } else if (u.pathname === `/auth/teams/${TEAM}/api-keys`) {
      out = u.searchParams.get("paginationToken") === "p2" ? { apiKeys: KEYS_PAGE_2 } : { apiKeys: KEYS_PAGE_1, paginationToken: "p2" };
    } else if (u.pathname === `/v1/billing/teams/${TEAM}/usage`) {
      const unit = body?.analyticsRequest?.timeUnit;
      const start = String((body?.analyticsRequest?.timeRange as { startTime?: string } | undefined)?.startTime ?? "");
      // Daily reads: only the span that holds the fixture's days answers rows.
      const series = unit === "TIME_UNIT_HOUR" ? HOURLY : start >= "2026-12-01" ? DAILY : [];
      out = { timeSeries: series, limitReached: o.limitReached ?? false };
    } else if (u.pathname === `/v1/billing/teams/${TEAM}/prepaid/balance`) {
      out = { changes: [{ teamId: TEAM, changeOrigin: "PURCHASE", amount: { val: "-5000" } }, { teamId: TEAM, changeOrigin: "SPEND", amount: { val: "750" } }], total: { val: "-4250" } };
    } else if (u.pathname === `/v1/billing/teams/${TEAM}/postpaid/spending-limits`) {
      out = { spendingLimits: { hardSlAuto: { val: "100000" }, effectiveHardSl: { val: "100000" }, softSl: { val: "30000" }, effectiveSl: { val: "30000" } } };
    } else {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => out };
  };
  return { fetch, calls };
}

const SECRET = "placeholder-xai-SECRET-5";
const config = fixtureConfig();
/** The registered xai connector. Before it exists this throws, so every test fails (RED). */
function xai(): Connector {
  const c = connectorFor("xai");
  if (!c) throw new assert.AssertionError({ message: "no xai connector registered" });
  return c;
}
/** Its native fetch, derive and collect: a connector without all three fails the test, never a skipped call. */
function xaiRaw(): { fetch: NonNullable<Connector["fetch"]>; derive: NonNullable<Connector["derive"]>; collect: NonNullable<Connector["collect"]> } {
  const { fetch, derive, collect } = xai();
  if (!fetch || !derive || !collect) throw new assert.AssertionError({ message: "xai must have native fetch, derive and collect" });
  return { fetch, derive, collect };
}
/** Its runway monitor; a missing or stub monitor fails the test. */
function xaiMonitor(): NonNullable<Connector["monitor"]> {
  const m = xai().monitor;
  if (!m || m.stub) throw new assert.AssertionError({ message: "xai has no runway monitor" });
  return m;
}
const read = (f: Fake, log?: (m: Record<string, unknown>) => void): Promise<MonitorResult> => {
  return xaiMonitor().run({ apiKey: SECRET, now: NOW, fetchImpl: f.fetch, owners: config.owners, limits: { balance: null }, state: new MemoryState(), log, sleep: noSleep });
};
const byId = (ws: Watch[]) => Object.fromEntries(ws.map((w) => [w.id, w]));
const near = (a: number | null, b: number, eps = 0.01) => assert.ok(a != null && Math.abs(a - b) < eps, `${a} != ${b}`);
const why = (e: ReturnType<typeof evaluate>) => e.reasons.map((r) => r.text).join("; ");
const ratio = (e: ReturnType<typeof evaluate>) => e.reasons.some((r) => /x the 7 day average/.test(r.text));

/** The fixture config with the xai connector as its only AI connector. */
function xaiOnly(): SpendConfig {
  const yaml = readFileSync(join(FIXTURES, "highwater.yaml"), "utf8").replace("connectors:\n", "connectors:\n  xai:\n    type: xai\n").replace("    type: openai\n", "    type: openai\n    enabled: false\n").replace("    type: openrouter\n", "    type: openrouter\n    enabled: false\n");
  return parseConfig(yaml);
}
const ENV = { XAI_MANAGEMENT_KEY: SECRET, TEST_SLACK_WEBHOOK: "https://hooks.example.invalid/slack" };

describe("xAI runway monitor: keys, balance and spending limit from the management API", () => {
  it("finds the team from the management key, reads every key page, and real 24 h / 7 day spend per key", async () => {
    const f = xaiFetch();
    const w = byId((await read(f)).watches);
    assert.deepEqual(Object.keys(w).sort(), ["xai#balance#team", "xai#key#key-fake-idle", "xai#key#key-fake-old", "xai#key#key-fake-paused", "xai#key#key-fake-young", "xai#org_limit#team"]);
    const old = w["xai#key#key-fake-old"];
    assert.equal(old.platform, "xai");
    assert.equal(old.kind, "key");
    assert.equal(old.name, "fake-batch-job (…e000)");
    assert.equal(old.ref, "key-fake-old");
    near(old.spend24hUsd, 120);
    near(old.spend7dUsd, 6 * 24 * 0.5 + 120);
    assert.equal(old.createdAt?.toISOString(), "2026-10-01T00:00:00.000Z");
    assert.equal(old.disabled, false);
    near(w["xai#key#key-fake-young"].spend24hUsd, 100);
    near(w["xai#key#key-fake-young"].spend7dUsd, 150);
    assert.equal(w["xai#key#key-fake-paused"].disabled, true, "disabled sent as the string \"true\"");
    near(w["xai#key#key-fake-paused"].spend24hUsd, 0);
    near(w["xai#key#key-fake-paused"].spend7dUsd, 20);
    near(w["xai#key#key-fake-idle"].spend7dUsd, 0);

    // Both key pages, the bearer management key on every call, and an hourly usage read grouped by key.
    assert.equal(f.calls.filter((c) => c.url.includes("/api-keys")).length, 2);
    assert.ok(f.calls.every((c) => c.headers.Authorization === `Bearer ${SECRET}`));
    const usage = f.calls.filter((c) => c.url.endsWith("/usage"));
    assert.equal(usage.length, 1);
    assert.equal(usage[0].method, "POST");
    assert.equal(usage[0].body?.analyticsRequest?.timeUnit, "TIME_UNIT_HOUR");
    assert.deepEqual(usage[0].body?.analyticsRequest?.groupBy, ["api_key_id"]);
    assert.deepEqual(usage[0].body?.analyticsRequest?.values, [{ name: "usd", aggregation: "AGGREGATION_SUM" }]);
  });

  it("an expired key is disabled too", async () => {
    const f = xaiFetch({ body: { [`/auth/teams/${TEAM}/api-keys`]: { apiKeys: [key({ apiKeyId: "key-fake-paused", name: "fake-expired", expireTime: "2026-12-01T00:00:00Z" })] } } });
    assert.equal(byId((await read(f)).watches)["xai#key#key-fake-paused"].disabled, true);
  });

  it("the prepaid balance and the spending limit come from the API, in dollars", async () => {
    const w = byId((await read(xaiFetch())).watches);
    const bal = w["xai#balance#team"];
    assert.equal(bal.kind, "balance");
    near(bal.remainingUsd, 42.5);
    near(bal.spend24hUsd, 120 + 100 + 21);
    const lim = w["xai#org_limit#team"];
    assert.equal(lim.kind, "org_limit");
    near(lim.limitUsd, 300);
    // Month to date: every key's spend since Dec 1 (the November hours are not counted).
    near(lim.remainingUsd, 300 - (72 + 120 + 150 + 20 + 21));
    assert.equal(lim.resetLabel, "monthly");
  });

  it("a spending limit of 0 (prepaid only) gives no limit watch", async () => {
    const f = xaiFetch({ body: { [`/v1/billing/teams/${TEAM}/postpaid/spending-limits`]: { spendingLimits: { effectiveSl: { val: "0" }, softSl: { val: "0" } } } } });
    assert.ok(!(await read(f)).watches.some((x) => x.kind === "org_limit"));
  });
});

describe("xAI watches through evaluate", () => {
  it("a disabled key with no disabled time is not CRITICAL for its 7 day spend: that may all be from before", async () => {
    const e = evaluate(byId((await read(xaiFetch())).watches)["xai#key#key-fake-paused"], NOW);
    assert.ok(!e.reasons.some((r) => /disabled/.test(r.text)), why(e));
  });

  it("an expired key uses its expireTime: spend in the hours after it is CRITICAL, spend before is not", async () => {
    const keys = { [`/auth/teams/${TEAM}/api-keys`]: { apiKeys: [key({ apiKeyId: "key-fake-paused", name: "fake-expired", expireTime: "2026-12-09T10:00:00Z" })] } };
    const w = byId((await read(xaiFetch({ body: keys }))).watches)["xai#key#key-fake-paused"];
    assert.equal(w.disabledAt?.toISOString(), "2026-12-09T10:00:00.000Z");
    assert.equal(w.disabledAtFrom, "provider");
    const before = evaluate({ ...w, hourlySpend: [{ startMs: Date.parse("2026-12-09T08:00:00Z"), usd: 40 }] }, NOW);
    assert.ok(!before.reasons.some((r) => /disabled/.test(r.text)), why(before));
    const after = evaluate({ ...w, hourlySpend: [{ startMs: Date.parse("2026-12-09T12:00:00Z"), usd: 4 }] }, NOW);
    assert.equal(after.level, Level.CRITICAL, why(after));
    assert.ok(after.reasons.some((r) => r.text === "key is disabled but spent $4.00 since it was disabled 7.1 h ago"), why(after));
  });

  it("an old key with a real spike is URGENT on the 24 h vs 7 day ratio", async () => {
    const e = evaluate(byId((await read(xaiFetch())).watches)["xai#key#key-fake-old"], NOW);
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(ratio(e), why(e));
  });

  it("a key under 48 h old gets no spike ratio (the shared young-key rule, from createTime)", async () => {
    const w = byId((await read(xaiFetch())).watches)["xai#key#key-fake-young"];
    assert.equal(w.createdAt?.toISOString(), "2026-12-08T11:05:00.000Z");
    const e = evaluate(w, NOW);
    assert.equal(e.level, Level.OK, why(e));
    assert.ok(!ratio(e), why(e));
    assert.ok(e.reasons.some((r) => r.text === "key is under 48 h old: no spike ratio"), why(e));
  });

  it("a balance that runs dry within hours is CRITICAL", async () => {
    const e = evaluate(byId((await read(xaiFetch())).watches)["xai#balance#team"], NOW);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.hoursLeft != null && e.hoursLeft < 12, why(e));
  });

  it("a spending limit passed this month is CRITICAL (requests are blocked)", async () => {
    const e = evaluate(byId((await read(xaiFetch())).watches)["xai#org_limit#team"], NOW);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.reasons.some((r) => r.text === "limit reached, requests are blocked"), why(e));
  });
});

describe("xAI: an API error is a failed read, never an empty result", () => {
  for (const path of ["/auth/management-keys/validation", `/auth/teams/${TEAM}/api-keys`, `/v1/billing/teams/${TEAM}/usage`, `/v1/billing/teams/${TEAM}/prepaid/balance`, `/v1/billing/teams/${TEAM}/postpaid/spending-limits`]) {
    it(`HTTP 500 on ${path} rejects`, async () => {
      await assert.rejects(read(xaiFetch({ fail: { [path]: 500 } })), (e: unknown) => e instanceof ApiError && /HTTP 500/.test(e.message));
    });
  }

  it("a usage answer with limitReached (incomplete) rejects", async () => {
    await assert.rejects(read(xaiFetch({ limitReached: true })), (e: unknown) => e instanceof ApiError);
  });

  it("an unexpected response shape rejects", async () => {
    await assert.rejects(read(xaiFetch({ body: { [`/v1/billing/teams/${TEAM}/usage`]: { rows: [] } } })), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
    await assert.rejects(read(xaiFetch({ body: { [`/v1/billing/teams/${TEAM}/prepaid/balance`]: { changes: [] } } })), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
  });

  it("a management key with no team scope fails loud", async () => {
    await assert.rejects(read(xaiFetch({ body: { "/auth/management-keys/validation": { apiKeyId: "mgmt-fake", scope: "SCOPE_ORGANIZATION", scopeId: "org-fake" } } })), /team/);
  });

  it("runOnce: the failure is a failed provider (provider_failed), with no secret in the logs", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await runOnce({ now: NOW, fetchImpl: xaiFetch({ fail: { [`/auth/teams/${TEAM}/api-keys`]: 500 } }).fetch, secrets: { xai: SECRET }, config, state: new MemoryState(), sink: new CaptureSink(), log: (m) => logs.push(m), sleep: noSleep });
    assert.equal(r.status.find((s) => s.platform === "xai")?.state, "failed");
    assert.ok(logs.some((l) => l.event === "provider_failed" && l.platform === "xai"), JSON.stringify(logs));
    assert.equal(r.good, false);
    assert.ok(!JSON.stringify(logs).includes("SECRET"));
  });

  it("digest: a failed read names xAI as not read", async () => {
    const kv: KvLike = { get: async () => null, put: async () => {} };
    const lines = await aiKeysDigestLines({ config: xaiOnly(), env: ENV, kv, now: NOW, fetchImpl: xaiFetch({ fail: { [`/v1/billing/teams/${TEAM}/usage`]: 500 } }).fetch, sleep: noSleep, log: () => {} });
    assert.deepEqual(lines, ["AI keys: not read: xAI"]);
  });
});

describe("xAI in the runway run and the digest's AI keys line", () => {
  it("runOnce reads xAI as a real provider and alerts on its keys, balance and limit", async () => {
    const sink = new CaptureSink();
    const r = await runOnce({ now: NOW, fetchImpl: xaiFetch().fetch, secrets: { xai: SECRET }, config, state: new MemoryState(), sink, log: () => {}, sleep: noSleep });
    assert.equal(r.status.find((s) => s.platform === "xai")?.state, "ok");
    assert.equal(r.good, true);
    const heads = sink.messages.map((m) => m.text.split("\n")[0]);
    // The paused key's spend is from before highwater first saw it disabled: no alert (disabled-key.test.ts).
    assert.ok(!heads.some((t) => t.includes("fake-paused-job")), JSON.stringify(heads));
    assert.ok(heads.some((t) => t.startsWith("*URGENT*") && t.includes("fake-batch-job")), JSON.stringify(heads));
    assert.ok(heads.some((t) => t.startsWith("*CRITICAL*") && t.includes("xAI prepaid balance")), JSON.stringify(heads));
  });

  it("the AI keys digest line lists xAI keys like the other providers", async () => {
    const kv: KvLike = { get: async () => null, put: async () => {} };
    const lines = await aiKeysDigestLines({ config: xaiOnly(), env: ENV, kv, now: NOW, fetchImpl: xaiFetch().fetch, sleep: noSleep, log: () => {} });
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /^AI keys at WARN or above \(1 of 4\): URGENT xAI "fake-batch-job \(…e000\)"/);
  });
});

describe("xAI spend: daily facts by key and model line from the usage API", () => {
  const OPTIONS = { service: "xai", auth: { management_key_env: "XAI_MANAGEMENT_KEY" }, limits: {} };
  const ctx = (fetchImpl: FetchLike, logs: Record<string, unknown>[], from = "2026-12-06", to = "2026-12-12"): CollectContext<unknown> => ({ id: "xai", options: OPTIONS, secrets: { management_key_env: SECRET }, window: { from, to, backfill: false }, now: new Date("2026-12-12T21:00:00Z"), fetchImpl, log: (m) => logs.push(m) });

  it("fetch stores keys and daily rows; derive makes facts at key > description", async () => {
    const f = xaiFetch();
    const logs: Record<string, unknown>[] = [];
    const out = await xaiRaw().collect(ctx(f.fetch, logs));
    const lines = out.facts.map((x) => `${x.date} ${x.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} ${x.net.toFixed(2)}`).sort();
    assert.deepEqual(lines, [
      "2026-12-10 key:fake-batch-job (…e000) > sku:grok-4 input tokens 12.50",
      "2026-12-10 key:fake-batch-job (…e000) > sku:grok-4 output tokens 7.75",
      "2026-12-11 key:No API key > sku:grok-4 input tokens 1.10",
      "2026-12-11 key:fake-batch-job (…e000) > sku:grok-4 input tokens 3.25",
      "2026-12-11 key:key-fake-gone > sku:grok-3-mini input tokens 0.42",
    ]);
    assert.equal(out.facts.find((x) => x.path[0].name.startsWith("fake-batch"))?.path[0].id, "key-fake-old");
    assert.ok(out.facts.every((x) => x.service === "xai" && x.kind === "usage"));
    assert.equal(out.unreadable, 0);
    const usage = f.calls.filter((x) => x.url.endsWith("/usage"));
    assert.equal(usage.length, 1);
    assert.equal(usage[0].body?.analyticsRequest?.timeUnit, "TIME_UNIT_DAY");
    assert.deepEqual(usage[0].body?.analyticsRequest?.groupBy, ["api_key_id", "description"]);
    assert.deepEqual(usage[0].body?.analyticsRequest?.timeRange, { startTime: "2026-12-06 00:00:00", endTime: "2026-12-13 00:00:00", timezone: "Etc/UTC" });
  });

  it("a long window is read in spans of at most 31 days", async () => {
    const f = xaiFetch();
    await xaiRaw().collect(ctx(f.fetch, [], "2026-10-01", "2026-12-12"));
    assert.equal(f.calls.filter((x) => x.url.endsWith("/usage")).length, 3);
  });

  it("an API error rejects the read (the collector's failed source), never empty facts", async () => {
    await assert.rejects(xaiRaw().collect(ctx(xaiFetch({ fail: { [`/v1/billing/teams/${TEAM}/usage`]: 500 } }).fetch, [])), (e: unknown) => e instanceof ApiError && /HTTP 500/.test(e.message));
    await assert.rejects(xaiRaw().collect(ctx(xaiFetch({ limitReached: true }).fetch, [])), (e: unknown) => e instanceof ApiError);
  });
});
