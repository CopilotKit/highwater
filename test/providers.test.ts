import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { platformLimits, type Config } from "../src/ai-config.ts";
import { collectOpenAI } from "../src/connectors/openai/monitor.ts";
import { collectOpenRouter, estimate7d } from "../src/connectors/openrouter/monitor.ts";
import { ApiError } from "../src/http.ts";
import { evaluate } from "../src/levels.ts";
import { MemoryState } from "../src/state.ts";
import { Level, type FetchLike } from "../src/types.ts";
import { NOW, fakeFetch, fixtureConfig } from "./helpers.ts";

const near = (a: number | null, b: number, eps = 0.01) => assert.ok(a != null && Math.abs(a - b) < eps, `${a} != ${b}`);

describe("OpenRouter", () => {
  it("maps keys and the credit balance", async () => {
    const f = fakeFetch();
    const r = await collectOpenRouter({ fetchImpl: f.fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
    const byName = Object.fromEntries(r.watches.map((w) => [w.name, w]));
    const k = byName["robin-learning-rescore"];
    assert.equal(k.limitUsd, 500);
    assert.equal(k.remainingUsd, 40);
    assert.equal(k.spend24hUsd, 110); // usage_daily: no snapshot yet
    near(k.spend7dUsd, estimate7d({ usage_weekly: 300, usage_monthly: 460 }, NOW)!);
    assert.equal(k.resetAt?.toISOString(), "2027-01-01T00:00:00.000Z");
    assert.equal(k.owner, "Robin"); // name prefix "robin-" matches a person
    assert.equal(k.ownerPersonId, "robin");
    assert.equal(byName["eval-harness"].team, "platform"); // owners.yaml keys entry
    assert.equal(byName["docs-bot"].limitUsd, null);
    assert.equal(byName["docs-bot"].owner, null); // no owner signal: unowned
    const bal = byName["OpenRouter credit balance"];
    assert.equal(bal.kind, "balance");
    assert.equal(bal.remainingUsd, 108);
    assert.equal(r.snapshots.length, 5);
  });

  it("uses the snapshot from 24 h ago for a true rolling 24 h spend", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#or_hash_rescore", "2026-12-08T17:00:00.000Z", { usageUsd: 4300, at: "2026-12-08T17:05:00Z" });
    const r = await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    assert.equal(r.watches.find((w) => w.ref === "or_hash_rescore")!.spend24hUsd, 160);
  });

  it("falls back to usage_daily when the counter went down (key reset)", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#or_hash_rescore", "2026-12-08T17:00:00.000Z", { usageUsd: 99999, at: "2026-12-08T17:05:00Z" });
    const r = await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    assert.equal(r.watches.find((w) => w.ref === "or_hash_rescore")!.spend24hUsd, 110);
  });

  it("pages keys with offset until a short page", async () => {
    const f = fakeFetch();
    await collectOpenRouter({ fetchImpl: f.fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
    assert.equal(f.calls.filter((c) => c.includes("/keys")).length, 1); // 5 < 100: one page
  });

  it("scales week-to-date usage to 7 days, or month-to-date while the week holds less than a day", () => {
    // Wed 17:05 UTC = 2.71 days into the week
    near(estimate7d({ usage_weekly: 70, usage_monthly: 999 }, NOW), (70 / (65.0833333 / 24)) * 7);
    // Mon 2026-12-07 03:00 UTC: 0.125 days into the week, 6.125 days into the month.
    near(estimate7d({ usage_weekly: 10, usage_monthly: 61.25 }, new Date("2026-12-07T03:00:00Z")), 70);
    // Mon 2027-02-01 03:00 UTC: neither window holds a full day.
    assert.equal(estimate7d({ usage_weekly: 10, usage_monthly: 1 }, new Date("2027-02-01T03:00:00Z")), null);
  });
});

/** The openai collector's inputs, resolved from the config the way run.ts does (ai-config platformLimits). */
const openaiDeps = (c: Config) => ({ owners: c.owners, limits: platformLimits(c.limits, "openai") });

describe("OpenAI", () => {
  it("maps keys, spend limits, project and org limits, and the balance estimate", async () => {
    const f = fakeFetch();
    const r = await collectOpenAI({ fetchImpl: f.fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()) });
    const byId = Object.fromEntries(r.watches.map((w) => [w.id, w]));
    const frac = 17.0833333 / 24;

    const k = byId["openai#key#key_rescore"];
    assert.equal(k.limitUsd, 1500);
    near(k.remainingUsd, 470);
    near(k.spend24hUsd, 90 + 800 * (1 - frac));
    assert.equal(k.enforced, true);
    assert.equal(k.owner, "Robin"); // owner email matched to a person
    assert.equal(k.resetLabel, "monthly");

    assert.equal(byId["openai#key#key_ci"].owner, "service account in Platform");
    assert.equal(byId["openai#key#key_ci"].limitUsd, null);
    assert.equal(byId["openai#key#key_alex"].owner, "Alex");

    near(byId["openai#project_limit#proj_learning"].remainingUsd, 1470);
    near(byId["openai#org_limit#org"].remainingUsd, 5000 - 1351.9);
    near(byId["openai#balance#account"].remainingUsd, 2000 - 1351.9);
    assert.equal(byId["openai#balance#account"].source, "config");
  });

  it("skips archived projects and follows cost pages", async () => {
    const f = fakeFetch();
    await collectOpenAI({ fetchImpl: f.fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()) });
    assert.ok(!f.calls.some((c) => c.includes("proj_old")));
    const costCalls = f.calls.filter((c) => c.includes("/costs"));
    assert.equal(costCalls.length, 2);
    const q = new URL(costCalls[0]).searchParams;
    assert.deepEqual(q.getAll("group_by"), ["api_key_id", "project_id"]);
    assert.equal(q.get("bucket_width"), "1d");
    assert.equal(q.get("start_time"), String(Date.UTC(2026, 11, 1) / 1000));
  });
});

describe("AI provider fixes (CR round 1)", () => {
  type Logged = Record<string, unknown>;
  const orFetch = (keys: unknown, credits: unknown = { data: { total_credits: 100, total_usage: 10 } }): FetchLike => async (url) => {
    const body = new URL(url).pathname.endsWith("/credits") ? credits : keys;
    return { ok: true, status: 200, json: async () => body };
  };
  const key = (over: Record<string, unknown>) => ({ hash: "h1", name: "steady", label: null, disabled: false, limit: null, limit_remaining: null, limit_reset: null, usage: 1000, usage_daily: 0, usage_weekly: 0, usage_monthly: 0, created_at: "2026-11-01T00:00:00Z", updated_at: null, ...over });

  it("E25: early Monday UTC a steady key is not a spike (7 day figure near 7 x daily)", async () => {
    const mon = new Date("2026-12-14T03:00:00Z"); // Monday 03:00 UTC, 13.125 days into the month
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#h1", "2026-12-13T03:00:00.000Z", { usageUsd: 990, at: "2026-12-13T03:00:00Z" });
    const k = key({ usage: 1000, usage_daily: 1.25, usage_weekly: 1.25, usage_monthly: 131.25 });
    const r = await collectOpenRouter({ fetchImpl: orFetch({ data: [k] }), apiKey: "test", now: mon, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.id === "openrouter#key#h1")!;
    assert.equal(w.spend24hUsd, 10);
    near(w.spend7dUsd, 70);
    assert.equal(evaluate(w, mon).level, Level.OK, JSON.stringify(evaluate(w, mon).reasons));
  });

  it("E15: the usage_daily fallback is noted when the counter went down too", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#or_hash_rescore", "2026-12-08T17:00:00.000Z", { usageUsd: 99999, at: "2026-12-08T17:05:00Z" });
    const r = await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.ref === "or_hash_rescore")!;
    assert.ok(w.notes.some((n) => n.includes("usage_daily")), JSON.stringify(w.notes));
  });

  it("E21: an unexpected OpenRouter response shape fails the read", async () => {
    await assert.rejects(collectOpenRouter({ fetchImpl: orFetch({}), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() }), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
    await assert.rejects(collectOpenRouter({ fetchImpl: orFetch({ data: [] }, { data: {} }), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() }), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
  });

  it("E6: a balance as_of older than the cost lookback is noted, not silently overstated", async () => {
    const config = fixtureConfig();
    config.limits.balances[0].asOf = new Date("2026-01-01T00:00:00Z");
    const r = await collectOpenAI({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, ...openaiDeps(config) });
    const bal = r.watches.find((w) => w.id === "openai#balance#account")!;
    assert.ok(bal.notes.some((n) => /not counted/.test(n)), JSON.stringify(bal.notes));
  });

  it("E35: openai_read and openrouter_read are logged with counts and ms", async () => {
    const logs: Logged[] = [];
    await collectOpenAI({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()), log: (m) => logs.push(m) });
    await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState(), log: (m) => logs.push(m) });
    const oa = logs.find((l) => l.event === "openai_read")!;
    assert.ok(oa, JSON.stringify(logs));
    assert.equal(oa.projects, 2);
    assert.equal(oa.cost_pages, 2);
    assert.equal(typeof oa.ms, "number");
    const or = logs.find((l) => l.event === "openrouter_read")!;
    assert.equal(or.keys, 5);
    assert.equal(typeof or.ms, "number");
  });
});
