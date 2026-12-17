import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectAnthropic } from "../src/connectors/anthropic/monitor.ts";
import { evaluate } from "../src/levels.ts";
import { runOnce } from "../src/run.ts";
import { CaptureSink } from "../src/slack.ts";
import { KvState, MemoryState, ReadOnlyKV, type KvLike } from "../src/state.ts";
import { Level, LEVEL_NAMES, type FetchLike, type StateStore, type Watch } from "../src/types.ts";
import { fixtureConfig, keysFrom, noSleep } from "./helpers.ts";

// The disabled-key rule alerts only on spend after the key was disabled. Invented ids and names only.
// The three false alarms it must not raise, as seen on a live run (here with fake keys and amounts of the same shape):
//   A: a key disabled 2 days ago after a $1,000 burst, about $600 of it on the day it was disabled, nothing since.
//   B: a key last used 6 days ago and disabled 4 days ago, $2.11 in the 7 days.
//   C: a key with a sub-cent amount in the 7 days, shown as $0.00.
// NOW_LIVE is 2026-12-17 03:01 UTC; the cost export is refreshed through 00:00 UTC.
const H = 3_600_000;
const NOW_LIVE = new Date("2026-12-17T03:01:00Z");
const REFRESHED = "2026-12-17T00:00:00Z";
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
const at = (s: string) => Date.parse(s);
const config = fixtureConfig();
const SECRET = "placeholder-anthropic-SECRET-9";

const apiKey = (over: Record<string, unknown>) => ({
  type: "api_key",
  id: "apikey_fake",
  name: "fake",
  status: "active",
  created_at: "2026-10-01T00:00:00Z",
  created_by: null,
  expires_at: null,
  partial_key_hint: "sk-ant-api03-Fak...e000",
  scope: { type: "workspace", workspace_id: "wrkspc_fake" },
  ...over,
});

/** Hourly cost rows for one key: `usd` each hour for `hours` hours from `from` (ms). Amounts are cents strings. */
function hourly(key: string, from: number, hours: number, usd: number) {
  return Array.from({ length: hours }, (_, i) => ({
    starting_at: iso(from + i * H),
    ending_at: iso(from + (i + 1) * H),
    group: { api_key_id: key },
    cost: { amount: (usd * 100).toFixed(6), list_amount: (usd * 100).toFixed(6), currency: "USD", requests: 3 },
  }));
}

const KEYS = [
  apiKey({ id: "apikey_fake_burst", name: "fake-burst-job", status: "inactive" }),
  apiKey({ id: "apikey_fake_retired", name: "fake-retired-job", status: "inactive" }),
  apiKey({ id: "apikey_fake_tiny", name: "fake-tiny-job", status: "inactive" }),
];
const LIVE_ROWS = [
  // A: $415.77 three days before the disable, then $606 over the 16 hours up to it ($1,021.77 in 7 days). Disabled at 00:38.
  ...hourly("apikey_fake_burst", at("2026-12-12T18:00:00Z"), 3, 138.59),
  ...hourly("apikey_fake_burst", at("2026-12-14T08:00:00Z"), 16, 37.875),
  // B: $2.11 six days ago; disabled two days later.
  ...hourly("apikey_fake_retired", at("2026-12-10T20:00:00Z"), 1, 2.11),
  // C: less than a cent.
  ...hourly("apikey_fake_tiny", at("2026-12-13T09:00:00Z"), 1, 0.004),
];

/** The Admin API: one page of keys, no users, and the given cost rows refreshed through `refreshed`. */
function anthropicFetch(keys: unknown[], rows: unknown[], refreshed: string): FetchLike {
  return async (url) => {
    const u = new URL(url);
    let body: unknown;
    if (u.pathname === "/v1/organizations/api_keys") body = { data: keys, has_more: false };
    else if (u.pathname === "/v1/organizations/users") body = { data: [], has_more: false };
    else if (u.pathname === "/v1/organizations/analytics/cost") body = { data: rows, has_more: false, next_page: null, data_refreshed_at: refreshed };
    else return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
}

const byId = (ws: Watch[]) => Object.fromEntries(ws.map((w) => [w.id, w]));
const why = (e: ReturnType<typeof evaluate>) => `${LEVEL_NAMES[e.level]}: ${e.reasons.map((r) => r.text).join("; ")}`;
const disabledReason = (e: ReturnType<typeof evaluate>) => e.reasons.some((r) => r.level === Level.CRITICAL && /disabled/.test(r.text));

async function run(now: Date, fetchImpl: FetchLike, state: StateStore, secrets: Record<string, string>) {
  const sink = new CaptureSink();
  const r = await runOnce({ now, fetchImpl, secrets, config, state, sink, log: () => {}, sleep: noSleep });
  return { r, sink, level: (id: string) => r.evaluations.find((e) => e.watch.id === id)!.level };
}

describe("disabled key: no alert for spend from before the disable (live cases A, B, C)", () => {
  const ids = ["anthropic#key#apikey_fake_burst", "anthropic#key#apikey_fake_retired", "anthropic#key#apikey_fake_tiny"];
  const cases: [string, string][] = [
    ["A: disabled 2 days ago after a $1,000 burst, nothing since", ids[0]],
    ["B: last used 6 days ago, disabled 4 days ago, $2.11", ids[1]],
    ["C: a sub-cent amount ($0.00)", ids[2]],
  ];

  for (const [name, id] of cases) {
    it(`${name}: the Anthropic monitor and evaluate() raise no CRITICAL`, async () => {
      const r = await collectAnthropic({ fetchImpl: anthropicFetch(KEYS, LIVE_ROWS, REFRESHED), apiKey: SECRET, now: NOW_LIVE, owners: config.owners, sleep: noSleep });
      const w = byId(r.watches)[id];
      assert.equal(w.disabled, true);
      assert.ok((w.spend7dUsd ?? 0) > 0, "the key has spend in the 7 days: the old rule fired on it");
      const e = evaluate(w, NOW_LIVE);
      assert.ok(!disabledReason(e), why(e));
      assert.notEqual(e.level, Level.CRITICAL, why(e));
    });
  }

  it("A, B and C through two hourly runway runs (first sighting, then an hour later): no CRITICAL, no alert posted", async () => {
    const state = new MemoryState();
    const f = anthropicFetch(KEYS, LIVE_ROWS, REFRESHED);
    for (const now of [NOW_LIVE, new Date(NOW_LIVE.getTime() + H)]) {
      const { level, sink } = await run(now, f, state, { anthropic: SECRET });
      for (const id of ids) assert.notEqual(level(id), Level.CRITICAL, `${id} at ${now.toISOString()}`);
      assert.deepEqual(sink.messages.map((m) => m.text.split("\n")[0]), []);
    }
  });
});

describe("disabled key: spend after the disable is still CRITICAL", () => {
  const LEAKY = [apiKey({ id: "apikey_fake_leaky", name: "fake-leaky-job", status: "inactive" })];
  const LEAK_ID = "anthropic#key#apikey_fake_leaky";
  // $200 over the day before NOW_LIVE: the key was in use, then highwater first sees it disabled at 03:01.
  const BEFORE = hourly("apikey_fake_leaky", at("2026-12-16T00:00:00Z"), 24, 200 / 24);

  it("Anthropic (no disabled time from the API): spend in the hours after highwater first saw it disabled", async () => {
    const state = new MemoryState();
    const first = await run(NOW_LIVE, anthropicFetch(LEAKY, BEFORE, REFRESHED), state, { anthropic: SECRET });
    assert.notEqual(first.level(LEAK_ID), Level.CRITICAL, "first sighting: the spend so far is from before");
    // Four hours later the export runs through 06:00, and the key spent $5 an hour from 04:00: after the first sighting.
    const later = new Date(NOW_LIVE.getTime() + 4 * H);
    const rows = [...BEFORE, ...hourly("apikey_fake_leaky", at("2026-12-17T04:00:00Z"), 2, 5)];
    const second = await run(later, anthropicFetch(LEAKY, rows, "2026-12-17T06:00:00Z"), state, { anthropic: SECRET });
    assert.equal(second.level(LEAK_ID), Level.CRITICAL);
    assert.ok(second.sink.messages.some((m) => m.text.startsWith("*CRITICAL*") && m.text.includes("fake-leaky-job")), JSON.stringify(second.sink.messages.map((m) => m.text.split("\n")[0])));
  });

  it("Anthropic: spend in the hour of the first sighting itself does not count", async () => {
    const state = new MemoryState();
    await run(NOW_LIVE, anthropicFetch(LEAKY, BEFORE, REFRESHED), state, { anthropic: SECRET });
    const rows = [...BEFORE, ...hourly("apikey_fake_leaky", at("2026-12-17T03:00:00Z"), 1, 5)];
    const second = await run(new Date(NOW_LIVE.getTime() + 4 * H), anthropicFetch(LEAKY, rows, "2026-12-17T06:00:00Z"), state, { anthropic: SECRET });
    assert.notEqual(second.level(LEAK_ID), Level.CRITICAL);
  });

  it("Anthropic: an expired key uses the API's expiry time: spend after it is CRITICAL with no earlier sighting", async () => {
    const keys = [apiKey({ id: "apikey_fake_leaky", name: "fake-leaky-job", status: "expired", expires_at: "2026-12-16T12:00:00Z" })];
    const rows = [...hourly("apikey_fake_leaky", at("2026-12-16T00:00:00Z"), 12, 3), ...hourly("apikey_fake_leaky", at("2026-12-16T14:00:00Z"), 3, 3)];
    const r = await collectAnthropic({ fetchImpl: anthropicFetch(keys, rows, REFRESHED), apiKey: SECRET, now: NOW_LIVE, owners: config.owners, sleep: noSleep });
    const e = evaluate(byId(r.watches)[LEAK_ID], NOW_LIVE);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(disabledReason(e), why(e));
    // The same key with spend only before its expiry: no alert.
    const quiet = await collectAnthropic({ fetchImpl: anthropicFetch(keys, rows.slice(0, 12), REFRESHED), apiKey: SECRET, now: NOW_LIVE, owners: config.owners, sleep: noSleep });
    const q = evaluate(byId(quiet.watches)[LEAK_ID], NOW_LIVE);
    assert.ok(!disabledReason(q), why(q));
  });

  // OpenRouter reports no hourly cost, only cumulative usage: the spend after the first sighting is the counter's rise.
  const orKey = (over: Record<string, unknown>) => ({ hash: "or_fake_leaky", name: "fake-or-leaky", label: null, disabled: true, limit: null, limit_remaining: null, limit_reset: null, usage: 100, usage_daily: 0, usage_weekly: 100, usage_monthly: 100, created_at: "2026-11-01T00:00:00Z", updated_at: null, ...over });
  const orFetch = (keys: unknown[]): FetchLike => async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith("/credits") ? { data: { total_credits: 10000, total_usage: 10 } } : keysFrom(u, { data: keys });
    return { ok: true, status: 200, json: async () => body };
  };
  const OR_ID = "openrouter#key#or_fake_leaky";

  it("OpenRouter: usage that rises after highwater first saw the key disabled is CRITICAL", async () => {
    const state = new MemoryState();
    const first = await run(NOW_LIVE, orFetch([orKey({})]), state, { openrouter: "placeholder-openrouter-SECRET-9" });
    assert.notEqual(first.level(OR_ID), Level.CRITICAL, "first sighting: $100 of 7 day spend from before");
    const second = await run(new Date(NOW_LIVE.getTime() + H), orFetch([orKey({ usage: 112, usage_daily: 12, usage_weekly: 112, usage_monthly: 112 })]), state, { openrouter: "placeholder-openrouter-SECRET-9" });
    assert.equal(second.level(OR_ID), Level.CRITICAL);
  });

  it("OpenRouter: a disabled key whose usage does not move stays quiet, run after run", async () => {
    const state = new MemoryState();
    for (let i = 0; i < 3; i++) {
      const { level } = await run(new Date(NOW_LIVE.getTime() + i * H), orFetch([orKey({})]), state, { openrouter: "placeholder-openrouter-SECRET-9" });
      assert.notEqual(level(OR_ID), Level.CRITICAL, `run ${i}`);
    }
  });

  it("a key turned back on and off again starts a new disabled time: spend while it was on does not count", async () => {
    const state = new MemoryState();
    const secrets = { openrouter: "placeholder-openrouter-SECRET-9" };
    await run(NOW_LIVE, orFetch([orKey({})]), state, secrets);
    await run(new Date(NOW_LIVE.getTime() + H), orFetch([orKey({ disabled: false, usage: 150, usage_weekly: 150, usage_monthly: 150 })]), state, secrets);
    const off = await run(new Date(NOW_LIVE.getTime() + 2 * H), orFetch([orKey({ usage: 150, usage_weekly: 150, usage_monthly: 150 })]), state, secrets);
    assert.notEqual(off.level(OR_ID), Level.CRITICAL, "the $50 was spent while the key was on");
  });
});

describe("disabled key: the first sighting is kept in the kv store across runs", () => {
  const mapKv = (): KvLike & { rows: Map<string, string> } => {
    const rows = new Map<string, string>();
    return { rows, get: async (pk, sk) => rows.get(`${pk}|${sk}`) ?? null, put: async (pk, sk, data) => void rows.set(`${pk}|${sk}`, data) };
  };

  it("a new process reads the stored time back; turning the key back on clears it", async () => {
    const kv = mapKv();
    const id = "anthropic#key#apikey_fake_leaky";
    await new KvState(kv, () => NOW_LIVE).putDisabledSince(id, { at: NOW_LIVE.toISOString(), usageUsd: null });
    assert.deepEqual(await new KvState(kv, () => NOW_LIVE).getDisabledSince(id), { at: "2026-12-17T03:01:00.000Z", usageUsd: null });
    await new KvState(kv, () => NOW_LIVE).putDisabledSince(id, null);
    assert.equal(await new KvState(kv, () => NOW_LIVE).getDisabledSince(id), null);
  });

  it("a dry run (read-only store) stores nothing, so it never turns old spend into a leak", async () => {
    const kv = mapKv();
    const keys = [apiKey({ id: "apikey_fake_leaky", name: "fake-leaky-job", status: "inactive" })];
    const rows = hourly("apikey_fake_leaky", at("2026-12-16T00:00:00Z"), 24, 10);
    for (const now of [NOW_LIVE, new Date(NOW_LIVE.getTime() + 26 * H)]) {
      const { level } = await run(now, anthropicFetch(keys, rows, iso(now.getTime() - H)), new KvState(new ReadOnlyKV(kv), () => now), { anthropic: SECRET });
      assert.notEqual(level("anthropic#key#apikey_fake_leaky"), Level.CRITICAL);
    }
    assert.equal(kv.rows.size, 0);
  });
});
