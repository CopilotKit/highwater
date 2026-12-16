import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aiMonitorConfig } from "../src/ai-config.ts";
import { runOnce, type ProviderSecrets, type RunDeps } from "../src/run.ts";
import { CaptureSink } from "../src/slack.ts";
import { MemoryState } from "../src/state.ts";
import { Level, LEVEL_NAMES, type FetchLike, type MessageSink, type SlackMessage } from "../src/types.ts";
import { NOW, fakeFetch, fixtureConfig, fixtureSpendConfig, noSleep } from "./helpers.ts";

// Placeholders only. The test checks these never reach Slack or logs.
const SECRETS: ProviderSecrets = { openrouter: "placeholder-openrouter-SECRET-1", openai: "placeholder-openai-SECRET-2" };
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

function deps(over: Partial<RunDeps> = {}) {
  const sink = new CaptureSink();
  const logs: Record<string, unknown>[] = [];
  const f = fakeFetch();
  const d: RunDeps = {
    now: NOW,
    fetchImpl: f.fetch,
    secrets: SECRETS,
    config: fixtureConfig(),
    state: new MemoryState(),
    sink,
    log: (m) => logs.push(m),
    sleep: noSleep,
    ...over,
  };
  return { d, sink, logs, f };
}

describe("runOnce", () => {
  it("alerts on the fixture story, with no digest post of its own", async () => {
    const { d, sink } = deps();
    const r = await runOnce(d);
    const level = (id: string) => LEVEL_NAMES[r.evaluations.find((e) => e.watch.id === id)!.level];
    assert.equal(level("openrouter#key#or_hash_rescore"), "CRITICAL");
    assert.equal(level("openrouter#key#or_hash_eval"), "WARN"); // URGENT lowered: daily reset comes first
    assert.equal(level("openrouter#balance#account"), "CRITICAL"); // $108 left
    assert.equal(level("openrouter#key#or_hash_old"), "OK"); // disabled, no recent spend
    assert.equal(level("openai#key#key_rescore"), "URGENT"); // $320 in 24 h, 35 h left
    assert.equal(level("openai#project_limit#proj_learning"), "WARN");
    assert.equal(level("openai#balance#account"), "URGENT");
    assert.equal(level("openai#org_limit#org"), "OK");
    assert.equal(r.alertsSent, 6);
    assert.equal(sink.messages.length, 6);
    assert.equal(r.good, true);
  });

  it("cc's Alex and Sam on a new CRITICAL only: WARN and URGENT post with no cc, even with an owner Slack id (alert review, Dec 16, 2026)", async () => {
    const c = fixtureSpendConfig();
    for (const r of c.contributors) if (r.match.id === "or_hash_eval") r.set.slack_id = "U0EVAL"; // a WARN key whose owner has a Slack id
    const { d, sink } = deps({ config: aiMonitorConfig(c) });
    await runOnce(d);
    const crit = sink.messages.find((m) => m.text.includes("robin-learning-rescore"))!.text;
    assert.match(crit, /^\*CRITICAL\*/);
    assert.match(crit, /\ncc <@U0ALEX> <@U0SAM>$/);
    assert.match(sink.messages.find((m) => m.text.includes("eval-harness"))!.text, /^\*WARN\*/);
    assert.ok(sink.messages.some((m) => m.text.startsWith("*URGENT*: OpenAI key")));
    for (const m of sink.messages.filter((m) => !m.text.startsWith("*CRITICAL*"))) assert.doesNotMatch(m.text, /<@|\ncc /, m.text.split("\n")[0]);
  });

  it("cc's a key raised to CRITICAL, with no repost of its own after", async () => {
    const { d, sink } = deps();
    await d.state.putAlert("openrouter#key#or_hash_rescore", { level: Level.URGENT, sentLevel: Level.URGENT, sentAt: hours(-2).toISOString() });
    await runOnce(d);
    const raised = sink.messages.filter((m) => m.text.includes("robin-learning-rescore"));
    assert.equal(raised.length, 1);
    assert.match(raised[0].text, /^\*CRITICAL\*[^]*\ncc <@U0ALEX> <@U0SAM>$/);
    const before = sink.messages.length;
    await runOnce({ ...d, now: hours(24) });
    assert.equal(sink.messages.filter((m) => m.text.includes("robin-learning-rescore")).length, 1, "no repost 24 h later");
    assert.ok(sink.messages.length >= before);
  });

  it("does not repeat alerts on the next hourly run", async () => {
    const { d, sink } = deps();
    await runOnce(d);
    const before = sink.messages.length;
    const r2 = await runOnce({ ...d, now: hours(1) });
    assert.equal(r2.alertsSent, 0);
    assert.equal(sink.messages.length, before);
  });

  it("never reposts CRITICAL, URGENT or WARN while the level is unchanged, even 24 h or more later (alert review, Dec 16, 2026)", async () => {
    const { d, sink } = deps();
    // Every watch below was alerted at its current level 24 h ago, and 30 days ago.
    for (const ago of [24, 24 * 30]) {
      const sentAt = hours(-ago).toISOString();
      for (const [id, level] of [["openrouter#key#or_hash_rescore", Level.CRITICAL], ["openai#key#key_rescore", Level.URGENT], ["openai#project_limit#proj_learning", Level.WARN], ["openrouter#key#or_hash_eval", Level.WARN]] as const) {
        await d.state.putAlert(id, { level, sentLevel: level, sentAt });
      }
      const before = sink.messages.length;
      await runOnce(d);
      const heads = sink.messages.slice(before).map((m) => m.text.split("\n")[0]);
      assert.ok(!heads.some((h) => /rescore|eval-harness|Project budget: Learning/.test(h)), `${ago} h: ${heads.join(" | ")}`);
    }
  });

  it("runs the real two-day story: the URGENT key posts once, on day one only", async () => {
    const { d, sink } = deps();
    await runOnce(d);
    await runOnce({ ...d, now: hours(24) });
    const urgent = sink.messages.filter((m) => m.text.startsWith("*URGENT*: OpenAI key"));
    assert.equal(urgent.length, 1);
    const crit = sink.messages.filter((m) => m.text.startsWith("*CRITICAL*"));
    assert.equal(crit.length, new Set(crit.map((m) => m.text.split("\n")[0].replace(/ runs dry.*/, ""))).size, "each CRITICAL posted once");
  });

  it("posts one WARN after 3 failed runs in a row, then resets on success", async () => {
    const { d, sink, f } = deps();
    f.failPlatform("api.openai.com", 401);
    const failMsgs = () => sink.messages.filter((m) => m.text.includes("check failed"));
    for (let i = 0; i < 4; i++) {
      const r = await runOnce({ ...d, now: hours(i) });
      assert.equal(r.status.find((s) => s.platform === "openai")!.consecutiveFailures, i + 1);
      assert.equal(r.good, true); // OpenRouter was still read
    }
    assert.equal(failMsgs().length, 1);
    assert.match(failMsgs()[0].text, /OpenAI check failed 3 runs in a row/);
    assert.match(failMsgs()[0].text, /HTTP 401/);
    f.failPlatform("api.openai.com", null);
    await runOnce({ ...d, now: hours(5) });
    assert.equal(await d.state.getFailures("openai"), 0);
  });

  it("is not a good run when every provider fails (so no heartbeat)", async () => {
    const { d, f } = deps();
    f.failPlatform("api.openai.com", 500);
    f.failPlatform("openrouter.ai", 500);
    const r = await runOnce(d);
    assert.equal(r.good, false);
  });

  it("retries 5xx (the vendor client's 3 tries) before counting a failure", async () => {
    const { d, f } = deps();
    f.failPlatform("openrouter.ai", 503);
    await runOnce(d);
    assert.equal(f.calls.filter((c) => c.endsWith("/api/v1/credits")).length, 3);
  });

  it("skips a provider with no key yet, without counting a failure", async () => {
    const { d, f } = deps({ secrets: { ...SECRETS, openai: null } });
    const r = await runOnce(d);
    assert.equal(r.status.find((s) => s.platform === "openai")!.state, "not configured");
    assert.ok(!f.calls.some((c) => c.includes("api.openai.com")));
    assert.equal(await d.state.getFailures("openai"), 0);
  });

  it("never posts the AI spend digest on its own: before, at or after the digest time (alert review, Dec 16, 2026)", async () => {
    const { d, sink } = deps({ now: hours(-1) }); // 08:05 PT
    for (const now of [hours(-1), NOW, hours(1), hours(24)]) await runOnce({ ...d, now });
    assert.equal(sink.messages.filter((m) => m.text.startsWith("*AI spend digest*")).length, 0);
  });

  it("runs the Anthropic stub only when a key is configured", async () => {
    const off = await runOnce(deps().d);
    assert.ok(!off.status.some((s) => s.platform === "anthropic"));
    const on = await runOnce(deps({ secrets: { ...SECRETS, anthropic: "placeholder-anthropic-SECRET-3" } }).d);
    assert.equal(on.status.find((s) => s.platform === "anthropic")!.state, "stub");
  });

  it("never puts key values in Slack messages or logs", async () => {
    const { d, sink, logs, f } = deps();
    f.failPlatform("api.openai.com", 403);
    for (let i = 0; i < 3; i++) await runOnce({ ...d, now: hours(i) });
    const all = JSON.stringify([sink.messages, logs]);
    assert.ok(!all.includes("SECRET"));
  });

  it("stores the level of every watch for dedupe", async () => {
    const { d } = deps();
    await runOnce(d);
    const s = await d.state.getAlert("openrouter#key#or_hash_rescore");
    assert.equal(s?.level, Level.CRITICAL);
    assert.equal(s?.sentAt, NOW.toISOString());
  });

  it("posts the failure WARN on a later run when the post on the third failure fails", async () => {
    const { d, f } = deps();
    let warnTries = 0;
    const sink = new FlakySink((m) => m.text.includes("check failed") && ++warnTries === 1); // only the first WARN post fails
    f.failPlatform("api.openai.com", 401);
    for (let i = 0; i < 2; i++) await runOnce({ ...d, sink, now: hours(i) });
    await runOnce({ ...d, sink, now: hours(2) }).catch(() => null); // third failure: the WARN post fails
    assert.equal(sink.posted.filter((m) => m.text.includes("check failed")).length, 0);
    await runOnce({ ...d, sink, now: hours(3) });
    const warns = sink.posted.filter((m) => m.text.includes("check failed"));
    assert.equal(warns.length, 1);
    assert.match(warns[0].text, /OpenAI check failed 4 runs in a row/);
    await runOnce({ ...d, sink, now: hours(4) });
    assert.equal(sink.posted.filter((m) => m.text.includes("check failed")).length, 1); // not again while still failing
  });

  it("one failed Slack post does not stop the run: other posts go, snapshots are saved", async () => {
    const { d, logs } = deps();
    const sink = new FlakySink((_m, n) => n === 1); // the first post fails
    const r = await runOnce({ ...d, sink });
    assert.equal(sink.attempts, 6);
    assert.equal(sink.posted.length, 5);
    assert.equal(r.alertsSent, 5);
    assert.equal(r.good, false); // a lost alert: no heartbeat
    assert.ok([...(d.state as MemoryState).items.keys()].some((k) => k.startsWith("openrouter#key#") && /\|\d{4}-/.test(k)), "snapshots saved");
    assert.equal(logs.filter((l) => l.event === "alert_post_failed").length, 1);
    // The failed alert is not marked sent: the next run posts it again.
    const r2 = await runOnce({ ...d, sink, now: hours(1) });
    assert.equal(r2.alertsSent, 1);
  });

  it("the Anthropic stub alone is not a good run", async () => {
    const r = await runOnce(deps({ secrets: { anthropic: "placeholder-anthropic-SECRET-3" } }).d);
    assert.equal(r.status.find((s) => s.platform === "anthropic")!.state, "stub");
    assert.equal(r.good, false);
  });

  it("an enabled provider whose key env var is unset fails, and counts toward the WARN", async () => {
    const { d, f } = deps({ secrets: { ...SECRETS, openai: { missingEnv: "OPENAI_ADMIN_KEY" } } });
    const r = await runOnce(d);
    const s = r.status.find((x) => x.platform === "openai")!;
    assert.equal(s.state, "failed");
    assert.equal(s.consecutiveFailures, 1);
    assert.ok(!f.calls.some((c) => c.includes("api.openai.com")));
  });

  it("logs the stack of an unexpected provider error locally", async () => {
    const f = fakeFetch();
    const broken: FetchLike = async (url, init) => (url.endsWith("/api/v1/credits") ? { ok: true, status: 200, json: async () => ({ get data(): unknown { throw new TypeError("credits is undefined"); } }) } : f.fetch(url, init));
    const { d, logs } = deps({ fetchImpl: broken });
    await runOnce(d);
    const fail = logs.find((l) => l.event === "provider_failed" && l.platform === "openrouter")!;
    assert.equal(fail.error, "TypeError");
    assert.equal(typeof fail.stack, "string");
    assert.match(String(fail.message), /null|undefined/);
  });

  it("logs every provider read and every watch level change", async () => {
    const { d, logs } = deps();
    await runOnce(d);
    const reads = logs.filter((l) => l.event === "provider_read");
    assert.deepEqual(reads.map((l) => l.platform).sort(), ["openai", "openrouter"]);
    assert.ok(reads.every((l) => typeof l.watches === "number" && typeof l.ms === "number"));
    const changes = logs.filter((l) => l.event === "watch_level");
    assert.ok(changes.some((l) => l.id === "openrouter#key#or_hash_rescore" && l.from === "OK" && l.to === "CRITICAL" && l.sent === true));
    logs.length = 0;
    await runOnce(d); // same data, same time: no level changes
    assert.equal(logs.filter((l) => l.event === "watch_level").length, 0);
  });
});

/** Records every post; `fail(message, attemptNumber)` decides which posts throw. */
class FlakySink implements MessageSink {
  readonly posted: SlackMessage[] = [];
  attempts = 0;
  private readonly fail: (m: SlackMessage, n: number) => boolean;
  constructor(fail: (m: SlackMessage, n: number) => boolean) {
    this.fail = fail;
  }
  async post(m: SlackMessage): Promise<void> {
    this.attempts++;
    if (this.fail(m, this.attempts)) throw new Error("Slack webhook failed (HTTP 500)");
    this.posted.push(m);
  }
}
