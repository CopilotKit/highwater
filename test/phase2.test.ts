import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { aiMonitorConfig, resolveOwner, type OwnersConfig } from "../src/ai-config.ts";
import { runApp, runRunway, runwaySecrets } from "../src/app.ts";
import { main } from "../src/cli.ts";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, finishRun, migrate, startRun, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { MemoryHistoryStore, type HistoryStore } from "../src/history.ts";
import { NotionError } from "../src/notion-http.ts";
import { runOnce, type ProviderSecrets, type RunDeps } from "../src/run.ts";
import { CaptureSink, formatDigest, leaderboardDue, mentionsFor, ownerTotals } from "../src/slack.ts";
import { MemoryState, pgKv, type KvLike } from "../src/state.ts";
import { Level, type FetchLike } from "../src/types.ts";
import { startWeb } from "../src/web.ts";
import { FIXTURES, NOW, fakeFetch, fixtureConfig, fixtureSpendConfig, noSleep } from "./helpers.ts";

const MONDAY = new Date("2026-12-14T17:05:00Z"); // Mon 09:05 PST
const at = (base: Date, hours: number) => new Date(base.getTime() + hours * 3_600_000);
const SECRETS: ProviderSecrets = { openrouter: "placeholder-openrouter-SECRET-1", openai: "placeholder-openai-SECRET-2" };

function deps(over: Partial<RunDeps> = {}) {
  const sink = new CaptureSink();
  const f = fakeFetch();
  const d: RunDeps = { now: NOW, fetchImpl: f.fetch, secrets: SECRETS, config: fixtureConfig(), state: new MemoryState(), sink, sleep: noSleep, ...over };
  return { d, sink, f };
}

const TZ = "America/Los_Angeles";

describe("leaderboard", () => {
  it("is due once, on the weekly day from the digest time", () => {
    assert.equal(leaderboardDue(MONDAY, false, TZ, "09:00"), true);
    assert.equal(leaderboardDue(at(MONDAY, -1), false, TZ, "09:00"), false); // 08:05 PT
    assert.equal(leaderboardDue(NOW, false, TZ, "09:00"), false); // Wednesday
    assert.equal(leaderboardDue(MONDAY, true, TZ, "09:00"), false);
  });

  it("sums 7 day spend by owner across platforms, unowned grouped", async () => {
    const r = await runOnce(deps().d);
    const totals = ownerTotals(r.evaluations);
    assert.equal(totals[0].owner, "Robin");
    assert.equal(totals[0].keys, 2); // OpenRouter + OpenAI rescore keys
    assert.ok(Math.abs(totals[0].spend7dUsd - (774.39 + 995.76)) < 0.05);
    assert.equal(totals[0].topKey, "learning-rescoring (Learning)");
    const team = totals.find((t) => t.owner === "team platform")!;
    assert.equal(team.keys, 2); // eval-harness + ci-runner, mapped by team only
    assert.equal(totals.find((t) => t.owner === "unowned")!.keys, 2);
  });

  it("posts on Monday and not again that day", async () => {
    const { d, sink } = deps({ now: MONDAY });
    const r1 = await runOnce(d);
    assert.equal(r1.leaderboardSent, true);
    assert.ok(sink.messages.some((m) => m.text.startsWith("*AI spend leaderboard*")));
    assert.equal((await runOnce({ ...d, now: at(MONDAY, 1) })).leaderboardSent, false);
    assert.equal((await runOnce(deps().d)).leaderboardSent, false); // Wednesday
  });

  it("goes out on outputs.digest.weekly_on, not always Monday", async () => {
    const c = fixtureSpendConfig();
    c.outputs.digest.weekly_on = "wednesday";
    const r = await runOnce(deps({ config: aiMonitorConfig(c) }).d); // NOW is Wednesday 09:05 PT
    assert.equal(r.leaderboardSent, true);
    assert.equal((await runOnce(deps({ config: aiMonitorConfig(c), now: MONDAY }).d)).leaderboardSent, false);
  });
});

describe("daily history in runOnce", () => {
  it("writes one row per watch once per PT day from 9 AM", async () => {
    const store = new MemoryHistoryStore();
    const { d } = deps({ history: store, now: at(NOW, -1) }); // 08:05 PT
    assert.equal((await runOnce(d)).history, null);
    const r = await runOnce({ ...d, now: NOW });
    assert.deepEqual(r.history, { created: 12, updated: 0 });
    assert.equal((await runOnce({ ...d, now: at(NOW, 1) })).history, null); // already written today
    assert.ok([...store.rows.keys()].every((k) => k.startsWith("2026-12-09|")));
  });

  it("re-running the same day updates rows instead of adding (idempotent)", async () => {
    const store = new MemoryHistoryStore();
    await runOnce(deps({ history: store }).d);
    const again = await runOnce(deps({ history: store }).d); // fresh state = marker lost
    assert.deepEqual(again.history, { created: 0, updated: 12 });
    assert.equal(store.rows.size, 12);
  });

  it("waits for a failed provider, then writes what it has from 9 PM PT", async () => {
    const store = new MemoryHistoryStore();
    const { d, f } = deps({ history: store });
    f.failPlatform("api.openai.com", 500);
    assert.equal((await runOnce(d)).history, null);
    const late = await runOnce({ ...d, now: new Date("2026-12-10T05:05:00Z") }); // 21:05 PT
    assert.deepEqual(late.history, { created: 6, updated: 0 }); // OpenRouter rows only
  });

  it("a Notion failure never blocks alerts, and posts one WARN after 3 runs", async () => {
    const broken: HistoryStore = {
      find: async () => {
        throw new NotionError("query", 401);
      },
      create: async () => {},
      update: async () => {},
    };
    const { d, sink } = deps({ history: broken });
    const r1 = await runOnce(d);
    assert.equal(r1.alertsSent, 6); // provider alerts still went out
    for (let i = 1; i < 4; i++) await runOnce({ ...d, now: at(NOW, i) });
    const warns = sink.messages.filter((m) => m.text.includes("Notion history write failed"));
    assert.equal(warns.length, 1);
    assert.match(warns[0].text, /HTTP 401/);
  });
});

describe("owner Slack IDs", () => {
  it("mentions the critical people by Slack ID on CRITICAL", async () => {
    const cfg = fixtureConfig();
    assert.deepEqual(mentionsFor(cfg.owners, Level.CRITICAL, { slackId: null, name: null }), ["<@U0ALEX>", "<@U0SAM>"]);
    assert.deepEqual(mentionsFor(cfg.owners, Level.URGENT, { slackId: "U0OWNER", name: "x" }), ["<@U0OWNER>", "<@U0ALEX>"]);
  });

  it("takes a key-level slack_id from owners.yaml", async () => {
    const r = await runOnce(deps().d);
    const ci = r.evaluations.find((e) => e.watch.ref === "or_hash_ci")!.watch;
    assert.equal(ci.ownerSlackId, "U0CIOWNER");
    assert.equal(ci.owner, "team platform");
    assert.deepEqual(mentionsFor(fixtureConfig().owners, Level.WARN, { slackId: ci.ownerSlackId, name: ci.owner }), ["<@U0CIOWNER>"]);
  });

  it("lists unowned keys in the digest", async () => {
    const { d, sink } = deps();
    await runOnce(d);
    const digest = sink.messages.find((m) => m.text.startsWith("*AI spend digest*"))!.text;
    assert.match(digest, /Unowned keys with spend: 1 \(docs-bot\)/);
  });
});

describe("runApp (the runway monitor)", () => {
  function hostFetch() {
    const f = fakeFetch();
    const posted: string[] = [];
    let heartbeats = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url === "https://hooks.example.invalid/slack") {
        posted.push(JSON.parse(init!.body!).text);
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (url === "https://heartbeat.example.invalid/ping") {
        heartbeats++;
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return f.fetch(url, init);
    };
    return { fetchImpl, posted, heartbeats: () => heartbeats, f };
  }
  const secrets = { providers: SECRETS, slackWebhook: "https://hooks.example.invalid/slack", heartbeatUrl: "https://heartbeat.example.invalid/ping", notionToken: null };

  it("posts to Slack and pings the heartbeat after a good run", async () => {
    const h = hostFetch();
    const logs: Record<string, unknown>[] = [];
    const s = await runApp({ now: NOW, secrets, state: new MemoryState(), config: fixtureSpendConfig(), notionDatabaseId: null, dryRun: false, fetchImpl: h.fetchImpl, sleep: noSleep, log: (m) => logs.push(m) });
    assert.equal(s.heartbeat, "sent");
    assert.equal(h.heartbeats(), 1);
    assert.equal(h.posted.length, 7);
    assert.equal(s.historyRows, 0); // Notion not configured: skipped
    assert.ok(!JSON.stringify(logs).includes("SECRET"));
  });

  it("does not ping the heartbeat when every provider failed", async () => {
    const h = hostFetch();
    h.f.failPlatform("openrouter.ai", 500);
    h.f.failPlatform("api.openai.com", 500);
    const s = await runApp({ now: NOW, secrets, state: new MemoryState(), config: fixtureSpendConfig(), notionDatabaseId: null, dryRun: false, fetchImpl: h.fetchImpl, sleep: noSleep, log: () => {} });
    assert.equal(s.heartbeat, "skipped");
    assert.equal(h.heartbeats(), 0);
  });

  it("dry run logs messages and history rows, sends nothing", async () => {
    const h = hostFetch();
    const logs: Record<string, unknown>[] = [];
    const s = await runApp({ now: NOW, secrets, state: new MemoryState(), config: fixtureSpendConfig(), notionDatabaseId: null, dryRun: true, fetchImpl: h.fetchImpl, sleep: noSleep, log: (m) => logs.push(m) });
    assert.equal(h.posted.length, 0);
    assert.equal(h.heartbeats(), 0);
    assert.equal(logs.filter((l) => l.event === "dry_run_message").length, 7);
    assert.equal(logs.filter((l) => l.event === "dry_run_history_row").length, 12);
    assert.equal(s.historyRows, 12);
  });

  it("a heartbeat that cannot be reached does not fail a good run", async () => {
    const h = hostFetch();
    const logs: Record<string, unknown>[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url === "https://heartbeat.example.invalid/ping") throw new TypeError("fetch failed");
      return h.fetchImpl(url, init);
    };
    const s = await runApp({ now: NOW, secrets, state: new MemoryState(), config: fixtureSpendConfig(), notionDatabaseId: null, dryRun: false, fetchImpl, sleep: noSleep, log: (m) => logs.push(m) });
    assert.equal(s.good, true);
    assert.equal(s.heartbeat, "failed");
    assert.ok(logs.some((l) => l.event === "heartbeat_failed" && l.error === "TypeError"));
  });

  it("refuses to run for real without a Slack webhook", async () => {
    await assert.rejects(
      runApp({ now: NOW, secrets: { ...secrets, slackWebhook: null }, state: new MemoryState(), config: fixtureSpendConfig(), notionDatabaseId: null, dryRun: false, sleep: noSleep, log: () => {} }),
      /Slack webhook/,
    );
  });
});

/** In-memory kv table. Counts writes. */
function memKv(): KvLike & { rows: Map<string, string>; puts: number } {
  const rows = new Map<string, string>();
  const kv = {
    rows,
    puts: 0,
    async get(pk: string, sk: string) {
      return rows.get(`${pk}|${sk}`) ?? null;
    },
    async put(pk: string, sk: string, data: string) {
      kv.puts++;
      rows.set(`${pk}|${sk}`, data);
    },
  };
  return kv;
}

const KEY_ENV = { OPENAI_ADMIN_KEY: "placeholder-openai-SECRET-2", OPENROUTER_MANAGEMENT_KEY: "placeholder-openrouter-SECRET-1", TEST_SLACK_WEBHOOK: "https://hooks.example.invalid/slack" };

/** The fixture config plus a second, disabled OpenAI connector after the enabled one. */
function withDisabledTwin(): SpendConfig {
  const c = fixtureSpendConfig();
  const openai = c.connectors.find((k) => k.id === "openai")!;
  c.connectors.push({ ...openai, id: "openai-2", enabled: false, auth: { admin_key_env: "OPENAI_ADMIN_KEY_2" } });
  return c;
}

describe("runway wiring (config and env to runApp)", () => {
  it("a later disabled connector of the same type does not hide the enabled one", () => {
    const s = runwaySecrets(withDisabledTwin(), KEY_ENV);
    assert.equal(s.providers.openai, KEY_ENV.OPENAI_ADMIN_KEY);
    assert.equal(s.providers.openrouter, KEY_ENV.OPENROUTER_MANAGEMENT_KEY);
  });

  it("an enabled provider with its key env var unset is a failure, not 'not configured'", async () => {
    const s = runwaySecrets(fixtureSpendConfig(), { OPENROUTER_MANAGEMENT_KEY: KEY_ENV.OPENROUTER_MANAGEMENT_KEY });
    const r = await runOnce(deps({ secrets: s.providers }).d);
    assert.equal(r.status.find((x) => x.platform === "openai")!.state, "failed");
  });

  it("a disabled AI connector adds no limits, balances or watches", () => {
    const c = fixtureSpendConfig();
    c.connectors.find((k) => k.id === "openai")!.enabled = false;
    const cfg = aiMonitorConfig(c);
    assert.ok(!cfg.limits.balances.some((b) => b.platform === "openai"));
    assert.ok(!cfg.limits.orgLimits.some((b) => b.platform === "openai"));
    assert.ok(!("openai" in cfg.limits.autoRecharge));
    assert.ok(!("openai" in runwaySecrets(c, KEY_ENV).providers));
  });

  it("pings the heartbeat the config names after a good live run", async () => {
    const c = fixtureSpendConfig();
    c.outputs.heartbeat.url_env = "TEST_HEARTBEAT";
    const f = fakeFetch();
    let beats = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url === "https://heartbeat.example.invalid/ping") {
        beats++;
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (url === KEY_ENV.TEST_SLACK_WEBHOOK) return { ok: true, status: 200, json: async () => ({}) };
      return f.fetch(url, init);
    };
    const logs: Record<string, unknown>[] = [];
    const s = await runRunway({ config: c, env: { ...KEY_ENV, HIGHWATER_LIVE: "true", TEST_HEARTBEAT: "https://heartbeat.example.invalid/ping" }, kv: memKv(), live: true, now: NOW, fetchImpl, sleep: noSleep, log: (m) => logs.push(m) });
    assert.equal(s.heartbeat, "sent");
    assert.equal(beats, 1);
    const start = logs.find((l) => l.event === "run_start")!;
    assert.deepEqual(start, { event: "run_start", cmd: "runway", live: true, live_source: "env", connectors_enabled: ["openai", "openrouter", "ci"], outputs: "slack", notion: "off", heartbeat: "set" });
    assert.ok(!JSON.stringify(logs).includes("SECRET"));
  });

  it("a dry run writes nothing to the state store", async () => {
    const kv = memKv();
    await runRunway({ config: fixtureSpendConfig(), env: KEY_ENV, kv, live: false, now: NOW, fetchImpl: fakeFetch().fetch, sleep: noSleep, log: () => {} });
    assert.equal(kv.puts, 0);
  });
});

describe("digest text", () => {
  it("names the config that holds the limits, not limits.yaml", async () => {
    const r = await runOnce(deps().d);
    const text = formatDigest(r.evaluations, r.status, fixtureConfig(), NOW).text;
    assert.ok(!text.includes("limits.yaml"), text);
    assert.match(text, /highwater\.yaml/);
  });
});

describe("resolveOwner", () => {
  const owners: OwnersConfig = {
    people: {
      "mary-jane": { id: "mary-jane", name: "Mary Jane", slackId: null, emails: [], team: null },
      mary: { id: "mary", name: "Mary", slackId: null, emails: [], team: null },
      bo_li: { id: "bo_li", name: "Bo Li", slackId: null, emails: [], team: null },
    },
    keys: [],
    mentions: { urgent: [], critical: [] },
  };
  it("matches person ids that contain '-' or '_' from the key name prefix", () => {
    assert.equal(resolveOwner(owners, "openai", "k1", "mary-jane-prod").owner, "Mary Jane");
    assert.equal(resolveOwner(owners, "openai", "k2", "bo_li-eval").owner, "Bo Li");
    assert.equal(resolveOwner(owners, "openai", "k3", "mary-dev").owner, "Mary");
    assert.equal(resolveOwner(owners, "openai", "k4", "maryland-x").owner, null);
  });
});

// ---- On a real Postgres (TEST_DATABASE_URL, a database whose name contains "test") ----

const PG_URL = process.env.TEST_DATABASE_URL;
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(ENGINE, "migrations");
const FIXTURE_CONFIG = join(FIXTURES, "highwater.yaml");
const pgSkip = !PG_URL ? "TEST_DATABASE_URL not set" : !/test/.test(new URL(PG_URL).pathname) ? "TEST_DATABASE_URL must name a test database" : false;

/** Run the CLI in this process with console.log captured. */
async function runCli(argv: string[], env: Record<string, string>, now: Date): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const m = mock.method(console, "log", (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  try {
    const code = await main(argv, { HIGHWATER_CONFIG: FIXTURE_CONFIG, DATABASE_URL: PG_URL!, ...env }, now);
    return { code, lines };
  } finally {
    m.mock.restore();
  }
}
const events = (lines: string[]) => lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);

describe("runway, cli and web on Postgres", { skip: pgSkip }, () => {
  let db: Db;
  before(async () => {
    db = connect(PG_URL!);
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("a dry runway run reads the kv table but writes nothing to it", async () => {
    await db.query("delete from kv");
    await db.query("insert into kv (pk, sk, data, expires_at) values ('fail#openai', 'state', '2', null)");
    const s = await runRunway({ config: fixtureSpendConfig(), env: KEY_ENV, kv: pgKv(db), live: false, now: NOW, fetchImpl: fakeFetch().fetch, sleep: noSleep, log: () => {} });
    assert.equal(s.good, true);
    const rows = (await db.query<{ pk: string; data: string }>("select pk, data from kv order by pk")).rows;
    assert.deepEqual(rows, [{ pk: "fail#openai", data: "2" }]);
  });

  it("runway logs the start-of-run decisions and the migration result", async () => {
    const { code, lines } = await runCli(["runway"], { HIGHWATER_DRY_RUN: "true" }, NOW);
    const ev = events(lines);
    assert.equal(code, 1); // no provider key set: nothing was read
    assert.ok(ev.some((e) => e.event === "migrated" && Array.isArray(e.applied)));
    const start = ev.find((e) => e.event === "run_start")!;
    assert.equal(start.cmd, "runway");
    assert.equal(start.live, false);
    assert.equal(start.live_source, "env");
  });

  it("the alert command logs the action", async () => {
    const { code, lines } = await runCli(["alert", "987654", "acknowledged", "--by", "sam"], {}, NOW);
    assert.equal(code, 1);
    assert.ok(events(lines).some((e) => e.event === "alert_action" && e.id === 987654 && e.state === "acknowledged" && e.by === "sam" && e.ok === false));
  });

  it("backtest's default --to is the local date, not the UTC date", async () => {
    const c = parseConfig(readFixture());
    await syncRegistry(db, c);
    const fact = (date: string): FactInput => ({ service: "ci-runner", date, kind: "usage", basis: "usage", path: [{ kind: "repo", id: "web", name: "web" }], list: 10, discount: 0, net: 10, currency: "USD", quantity: null, unit: null });
    await upsertFacts(db, "ci", "metered", [fact("2026-12-12"), fact("2026-12-13")], 1, "2026-12-13");
    const { lines } = await runCli(["backtest", "--scope", "service:ci-runner"], {}, new Date("2026-12-13T03:00:00Z")); // Dec 12, 7 PM PST
    assert.match(lines.join("\n"), / to 2026-12-12\./);
  });

  it("/healthz is 503 when any one source is stale, even if another is fresh", async () => {
    const c = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  d13-fresh: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  d13-stale: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
`);
    await db.query("delete from collector_run where connector like 'd13-%'");
    const now = Date.now();
    await finishRun(db, await startRun(db, "d13-fresh", new Date(now - 10 * 60_000)), true, 0, 0, null, null);
    await finishRun(db, await startRun(db, "d13-stale", new Date(now - 100 * 3_600_000)), true, 0, 0, null, null);
    const server = startWeb({ config: c, db, port: 0, log: () => {}, auth: null });
    try {
      await new Promise((r) => server.once("listening", r));
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`);
      const body = (await res.json()) as { ok: boolean; sources: Record<string, { ok: boolean }> };
      assert.equal(res.status, 503);
      assert.equal(body.sources["d13-fresh"].ok, true);
      assert.equal(body.sources["d13-stale"].ok, false);
    } finally {
      server.close();
      await db.query("delete from collector_run where connector like 'd13-%'");
    }
  });

  it("/livez logs why the database check failed", async () => {
    const dead = connect("postgres://127.0.0.1:1/none_test");
    const logs: Record<string, unknown>[] = [];
    const server = startWeb({ config: fixtureSpendConfig(), db: dead, port: 0, log: (m) => logs.push(m), auth: null });
    try {
      await new Promise((r) => server.once("listening", r));
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/livez`);
      assert.equal(res.status, 503);
      assert.ok(logs.some((l) => l.event === "web_check_failed" && l.path === "/livez" && l.code === "ECONNREFUSED"), JSON.stringify(logs));
    } finally {
      server.close();
      await dead.end();
    }
  });
});

describe("cli top-level error log", () => {
  it("logs the error name and stack, not just the message", async () => {
    const run = promisify(execFile);
    const out = await run(process.execPath, [join(ENGINE, "src", "cli.ts"), "backtest"], { env: { ...process.env, HIGHWATER_CONFIG: FIXTURE_CONFIG } }).then(
      () => assert.fail("expected exit 1"),
      (e: { code: number; stdout: string }) => e,
    );
    assert.equal(out.code, 1);
    const ev = events(out.stdout.split("\n")).find((e) => e.event === "failed")!;
    assert.equal(ev.name, "Error");
    assert.match(String(ev.error), /needs --scope/);
    assert.match(String(ev.stack), /cli\.ts/);
  });
});

function readFixture(): string {
  return readFileSync(FIXTURE_CONFIG, "utf8");
}

