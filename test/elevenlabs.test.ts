import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { aiKeysDigestLines } from "../src/app.ts";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import { connectorFor } from "../src/connectors/registry.ts";
import type { CollectContext, Connector, MonitorResult, RawRecord } from "../src/connectors/types.ts";
import { ApiError } from "../src/http.ts";
import { evaluate } from "../src/levels.ts";
import { runOnce } from "../src/run.ts";
import { CaptureSink, formatAlert } from "../src/slack.ts";
import { MemoryState, type KvLike } from "../src/state.ts";
import { Level, type FetchLike, type Watch } from "../src/types.ts";
import { FIXTURES, NOW, fixtureConfig, noSleep } from "./helpers.ts";

/**
 * The ElevenLabs connector through its real code (registry -> monitor, fetch, derive) against a fake API shaped like
 * GET /v1/user/subscription (elevenlabs.io/docs/api-reference/user/subscription/get). Invented amounts only.
 * NOW is Wed 2026-12-09 17:05 UTC.
 */
const HOST = "api.elevenlabs.io";
const SUB_PATH = "/v1/user/subscription";
const unix = (s: string) => Math.floor(Date.parse(s) / 1000);

/** A subscription body: a Creator plan at 96% of its credits, overage on and uncapped, nothing owed yet. */
function sub(over: Record<string, unknown> = {}) {
  return {
    tier: "creator",
    character_count: 96_000,
    character_limit: 100_000,
    max_character_limit_extension: null,
    max_credit_limit_extension: "unlimited",
    can_extend_character_limit: true,
    allowed_to_extend_character_limit: true,
    voice_slots_used: 1,
    professional_voice_slots_used: 0,
    professional_voice_slots_used_in_workspace: 0,
    voice_limit: 30,
    voice_add_edit_counter: 0,
    professional_voice_limit: 1,
    can_extend_voice_limit: false,
    can_use_instant_voice_cloning: true,
    can_use_professional_voice_cloning: true,
    current_overage: { amount: "0", currency: "usd" },
    status: "active",
    open_invoices: [],
    has_open_invoices: false,
    next_character_count_reset_unix: unix("2026-12-20T00:00:00Z"),
    currency: "usd",
    billing_period: "monthly_period",
    character_refresh_period: "monthly_period",
    next_invoice: { amount_due_cents: 2200, discounts: [], next_payment_attempt_unix: unix("2026-12-20T00:00:00Z"), payment_intent_status: null, payment_intent_statusses: [] },
    ...over,
  };
}

interface Fake {
  fetch: FetchLike;
  calls: { url: string; headers: Record<string, string> }[];
}

function elevenFetch(o: { status?: number; body?: unknown } = {}): Fake {
  const calls: Fake["calls"] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const u = new URL(url);
    if (u.host !== HOST || u.pathname !== SUB_PATH) return { ok: false, status: 404, json: async () => ({}) };
    if (o.status) return { ok: false, status: o.status, json: async () => ({ detail: { status: "fake", message: "fake failure" } }) };
    return { ok: true, status: 200, json: async () => o.body ?? sub() };
  };
  return { fetch, calls };
}

const SECRET = "placeholder-elevenlabs-SECRET-6";
const config = fixtureConfig();
/** The registered elevenlabs connector. Before it exists this throws, so every test fails (RED). */
function eleven(): Connector {
  const c = connectorFor("elevenlabs");
  if (!c) throw new assert.AssertionError({ message: "no elevenlabs connector registered" });
  return c;
}
/** Its native fetch, derive and collect: a connector without all three fails the test, never a skipped call. */
function elevenRaw(): { fetch: NonNullable<Connector["fetch"]>; derive: NonNullable<Connector["derive"]>; collect: NonNullable<Connector["collect"]> } {
  const { fetch, derive, collect } = eleven();
  if (!fetch || !derive || !collect) throw new assert.AssertionError({ message: "elevenlabs must have native fetch, derive and collect" });
  return { fetch, derive, collect };
}
/** Its runway monitor; a missing or stub monitor fails the test. */
function elevenMonitor(): NonNullable<Connector["monitor"]> {
  const m = eleven().monitor;
  if (!m || m.stub) throw new assert.AssertionError({ message: "elevenlabs has no runway monitor" });
  return m;
}
const read = (f: Fake): Promise<MonitorResult> => {
  return elevenMonitor().run({ apiKey: SECRET, now: NOW, fetchImpl: f.fetch, owners: config.owners, limits: { balance: null }, state: new MemoryState(), sleep: noSleep });
};
const only = async (f: Fake): Promise<Watch> => {
  const r = await read(f);
  assert.equal(r.watches.length, 1, JSON.stringify(r.watches.map((w) => w.id)));
  return r.watches[0];
};
const why = (e: ReturnType<typeof evaluate>) => e.reasons.map((r) => r.text).join("; ");

function elevenOnly(): SpendConfig {
  const yaml = readFileSync(join(FIXTURES, "highwater.yaml"), "utf8").replace("connectors:\n", "connectors:\n  elevenlabs:\n    type: elevenlabs\n").replace("    type: openai\n", "    type: openai\n    enabled: false\n").replace("    type: openrouter\n", "    type: openrouter\n    enabled: false\n");
  return parseConfig(yaml);
}
const ENV = { ELEVENLABS_API_KEY: SECRET, TEST_SLACK_WEBHOOK: "https://hooks.example.invalid/slack" };

describe("ElevenLabs runway monitor: one workspace watch of credits used vs the plan limit", () => {
  it("reads the subscription with the xi-api-key header into one workspace-level watch, in credits", async () => {
    const f = elevenFetch();
    const w = await only(f);
    assert.equal(w.id, "elevenlabs#key#workspace");
    assert.equal(w.platform, "elevenlabs");
    assert.equal(w.kind, "key");
    assert.equal(w.unit, "credits");
    assert.equal(w.limitUsd, 100_000);
    assert.equal(w.remainingUsd, 4_000);
    assert.equal(w.enforced, false, "uncapped overage: passing the plan limit bills overage, requests still work");
    assert.equal(w.resetAt?.toISOString(), "2026-12-20T00:00:00.000Z");
    assert.equal(w.spend24hUsd, null, "credits are not dollars: no spike or runway rules on them");
    assert.ok(w.notes.some((n) => /overage is uncapped/.test(n)), JSON.stringify(w.notes));
    assert.ok(w.notes.some((n) => /next invoice \$22\.00/.test(n)), JSON.stringify(w.notes));
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].headers["xi-api-key"], SECRET);
  });

  it("96% of the plan's credits used is URGENT", async () => {
    const e = evaluate(await only(elevenFetch()), NOW);
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(e.reasons.some((r) => r.text === "96% of limit used"), why(e));
  });

  it("past the limit with uncapped overage: URGENT, and the overage so far is on the watch", async () => {
    const w = await only(elevenFetch({ body: sub({ character_count: 130_000, current_overage: { amount: "42.50", currency: "usd" } }) }));
    const e = evaluate(w, NOW);
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(e.reasons.some((r) => r.text === "alert-only limit passed (requests still work)"), why(e));
    assert.ok(w.notes.some((n) => /overage so far \$42\.50/.test(n)), JSON.stringify(w.notes));
  });

  it("overage off (max_credit_limit_extension 0) and the credits used up: CRITICAL, requests are blocked", async () => {
    const e = evaluate(await only(elevenFetch({ body: sub({ character_count: 100_000, max_credit_limit_extension: 0, can_extend_character_limit: false }) })), NOW);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.reasons.some((r) => r.text === "limit reached, requests are blocked"), why(e));
  });

  it("a capped overage adds its credits to the limit, which then blocks", async () => {
    const w = await only(elevenFetch({ body: sub({ character_count: 120_000, max_credit_limit_extension: 50_000 }) }));
    assert.equal(w.limitUsd, 150_000);
    assert.equal(w.remainingUsd, 30_000);
    assert.equal(w.enforced, true);
    assert.equal(evaluate(w, NOW).level, Level.WARN);
  });

  it("the alert names credits, never dollars, for the limit", async () => {
    const e = evaluate(await only(elevenFetch()), NOW);
    const text = formatAlert(e, config.owners, "America/Los_Angeles").text;
    assert.match(text, /Remaining: 4,000 credits of 100,000 credits alert-only limit/);
  });
});

describe("ElevenLabs: an API error is a failed read, never an empty result", () => {
  it("HTTP 500 rejects", async () => {
    await assert.rejects(read(elevenFetch({ status: 500 })), (e: unknown) => e instanceof ApiError && /HTTP 500/.test(e.message));
  });

  it("a body without the credit counts rejects", async () => {
    await assert.rejects(read(elevenFetch({ body: { tier: "creator" } })), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
  });

  it("runOnce: the failure is a failed provider (provider_failed), with no secret in the logs", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await runOnce({ now: NOW, fetchImpl: elevenFetch({ status: 401 }).fetch, secrets: { elevenlabs: SECRET }, config, state: new MemoryState(), sink: new CaptureSink(), log: (m) => logs.push(m), sleep: noSleep });
    assert.equal(r.status.find((s) => s.platform === "elevenlabs")?.state, "failed");
    assert.ok(logs.some((l) => l.event === "provider_failed" && l.platform === "elevenlabs"), JSON.stringify(logs));
    assert.equal(r.good, false);
    assert.ok(!JSON.stringify(logs).includes("SECRET"));
  });
});

describe("ElevenLabs in the runway run and the digest's AI keys line", () => {
  it("runOnce alerts on the workspace credits", async () => {
    const sink = new CaptureSink();
    const r = await runOnce({ now: NOW, fetchImpl: elevenFetch().fetch, secrets: { elevenlabs: SECRET }, config, state: new MemoryState(), sink, log: () => {}, sleep: noSleep });
    assert.equal(r.status.find((s) => s.platform === "elevenlabs")?.state, "ok");
    assert.ok(sink.messages.some((m) => m.text.startsWith("*URGENT*") && m.text.includes("ElevenLabs workspace credits")), JSON.stringify(sink.messages.map((m) => m.text.split("\n")[0])));
  });

  it("the AI keys digest line lists the ElevenLabs workspace like the other providers", async () => {
    const kv: KvLike = { get: async () => null, put: async () => {} };
    const lines = await aiKeysDigestLines({ config: elevenOnly(), env: ENV, kv, now: NOW, fetchImpl: elevenFetch().fetch, sleep: noSleep, log: () => {} });
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /^AI keys at WARN or above \(1 of 1\): URGENT ElevenLabs "ElevenLabs workspace credits"/);
  });

  it("digest: a failed read names ElevenLabs as not read", async () => {
    const kv: KvLike = { get: async () => null, put: async () => {} };
    const lines = await aiKeysDigestLines({ config: elevenOnly(), env: ENV, kv, now: NOW, fetchImpl: elevenFetch({ status: 500 }).fetch, sleep: noSleep, log: () => {} });
    assert.deepEqual(lines, ["AI keys: not read: ElevenLabs"]);
  });
});

describe("ElevenLabs spend: the overage accrued each day, from daily subscription snapshots", () => {
  const OPTIONS = { service: "elevenlabs", auth: { api_key_env: "ELEVENLABS_API_KEY" }, limits: {} };
  const ctx = (fetchImpl: FetchLike, logs: Record<string, unknown>[], from = "2026-12-06", to = "2026-12-12", now = new Date("2026-12-12T21:00:00Z")): CollectContext<unknown> => ({ id: "elevenlabs", options: OPTIONS, secrets: { api_key_env: SECRET }, window: { from, to, backfill: false }, now, fetchImpl, log: (m) => logs.push(m) });

  it("fetch stores today's snapshot under today, and never claims the other days complete", async () => {
    const f = elevenFetch({ body: sub({ current_overage: { amount: "3.00", currency: "usd" } }) });
    const out = await elevenRaw().fetch(ctx(f.fetch, []));
    assert.equal(out.records.length, 1);
    assert.equal(out.records[0].day, "2026-12-12");
    assert.equal(out.records[0].key, "2026-12-12");
    assert.deepEqual(out.complete, [], "a read holds only today's snapshot: stored days must stay");
    assert.equal(out.unreadable, 0);
  });

  /** One stored snapshot: day, cumulative overage (USD), credits used, and the period's reset. */
  const snap = (day: string, overage: string, credits: number, reset: string): RawRecord => ({ kind: "elevenlabs.subscription", key: day, day, payload: sub({ current_overage: { amount: overage, currency: "usd" }, character_count: credits, next_character_count_reset_unix: unix(reset) }) });
  const P1 = "2026-12-11T00:00:00Z";
  const P2 = "2027-01-11T00:00:00Z";
  const derive = (records: RawRecord[], from: string, to: string) => elevenRaw().derive(records, { id: "elevenlabs", options: OPTIONS, window: { from, to, backfill: false }, now: new Date(`${to}T21:00:00Z`), log: () => {} });

  it("derive: each day's fact is the overage added since the previous snapshot; a new period starts from zero", () => {
    const records = [snap("2026-12-05", "10.00", 110_000, P1), snap("2026-12-06", "12.50", 112_000, P1), snap("2026-12-07", "12.50", 112_000, P1), snap("2026-12-08", "20.00", 118_000, P1), snap("2026-12-10", "25.00", 122_000, P1), snap("2026-12-11", "1.25", 1_000, P2), snap("2026-12-12", "3.00", 2_400, P2)];
    const out = derive(records, "2026-12-06", "2026-12-12");
    const lines = out.facts.map((x) => `${x.date} ${x.path.map((p) => `${p.kind}:${p.id}`).join(" > ")} ${x.net.toFixed(2)} ${x.quantity} ${x.unit}`).sort();
    assert.deepEqual(lines, [
      "2026-12-06 sku:overage 2.50 2000 Credits",
      "2026-12-08 sku:overage 7.50 6000 Credits",
      // Dec 9 was not read: Dec 10's rise covers both days.
      "2026-12-09 sku:overage 2.50 2000 Credits",
      "2026-12-10 sku:overage 2.50 2000 Credits",
      "2026-12-11 sku:overage 1.25 1000 Credits",
      "2026-12-12 sku:overage 1.75 1400 Credits",
    ]);
    assert.ok(out.facts.every((x) => x.service === "elevenlabs" && x.kind === "usage"));
    assert.equal(out.unreadable, 0);
  });

  it("derive: a first snapshot of a period that began this month counts its whole overage, over the period's days so far", () => {
    const out = derive([snap("2026-12-12", "3.00", 2_400, P2)], "2026-12-11", "2026-12-12");
    assert.deepEqual(out.facts.map((x) => [x.date, x.net]), [["2026-12-11", 1.5], ["2026-12-12", 1.5]]);
  });

  it("derive: a snapshot whose earlier days cannot be seen is unreadable, never a lump of the whole period", () => {
    const out = derive([snap("2026-12-02", "5.00", 105_000, P1)], "2026-12-01", "2026-12-03");
    assert.equal(out.facts.length, 0);
    assert.equal(out.unreadable, 1, "unreadable keeps stored facts (no zeroing)");
  });

  it("collect through fetch and derive gives the overage of a new period's first day", async () => {
    const f = elevenFetch({ body: sub({ current_overage: { amount: "3.00", currency: "usd" }, next_character_count_reset_unix: unix(P2) }) });
    const out = await elevenRaw().collect(ctx(f.fetch, [], "2026-12-11", "2026-12-12"));
    assert.deepEqual(out.facts.map((x) => [x.date, x.path[0].id, x.net]), [["2026-12-11", "overage", 1.5], ["2026-12-12", "overage", 1.5]]);
  });

  it("an API error rejects the read (the collector's failed source), never empty facts", async () => {
    await assert.rejects(elevenRaw().collect(ctx(elevenFetch({ status: 500 }).fetch, [])), (e: unknown) => e instanceof ApiError && /HTTP 500/.test(e.message));
  });
});
