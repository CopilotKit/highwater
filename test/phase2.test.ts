import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { aiMonitorConfig, resolveOwner, type OwnersConfig } from "../src/ai-config.ts";
import { aiKeysDigestLines, runApp, runRunway, runwaySecrets } from "../src/app.ts";
import { main } from "../src/cli.ts";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, finishRun, migrate, startRun, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { MemoryHistoryStore, type HistoryStore } from "../src/history.ts";
import { NotionError } from "../src/notion-http.ts";
import { runOnce, type ProviderSecrets, type RunDeps } from "../src/run.ts";
import { CaptureSink, formatAiKeysLine, formatDigest, mentionsFor } from "../src/slack.ts";
import { MemoryState, pgKv, type KvLike } from "../src/state.ts";
import { Level, type Evaluation, type FetchLike, type LevelValue, type Platform } from "../src/types.ts";
import { startWeb } from "../src/web.ts";
import { FIXTURES, NOW, fakeFetch, fixtureConfig, fixtureSpendConfig, noSleep, watch } from "./helpers.ts";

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

describe("no leaderboard and no AI spend digest of its own (alert review, Dec 16, 2026)", () => {
  const own = (text: string) => text.startsWith("*AI spend leaderboard*") || text.startsWith("*AI spend digest*");

  it("posts neither on Monday from the digest time, nor on the next run", async () => {
    const { d, sink } = deps({ now: MONDAY });
    await runOnce(d);
    await runOnce({ ...d, now: at(MONDAY, 1) });
    assert.equal(sink.messages.filter((m) => own(m.text)).length, 0, sink.messages.map((m) => m.text.split("\n")[0]).join(" | "));
    assert.ok(sink.messages.length > 0, "the run still posts its alerts");
  });

  it("posts neither on the outputs.digest.weekly_on day: the key still loads, it is unused", async () => {
    const c = fixtureSpendConfig();
    c.outputs.digest.weekly_on = "wednesday";
    const { d, sink } = deps({ config: aiMonitorConfig(c) }); // NOW is Wednesday 09:05 PT
    await runOnce(d);
    assert.equal(sink.messages.filter((m) => own(m.text)).length, 0);
  });

  it("never ranks people by spend in what it posts", async () => {
    const { d, sink } = deps({ now: MONDAY });
    await runOnce(d);
    for (const m of sink.messages) assert.doesNotMatch(m.text, /by owner|Share|leaderboard/i, m.text);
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
  it("mentions the critical people by Slack ID on CRITICAL, and nobody below it (alert review, Dec 16, 2026)", async () => {
    const cfg = fixtureConfig();
    assert.deepEqual(mentionsFor(cfg.owners, Level.CRITICAL), ["<@U0ALEX>", "<@U0SAM>"]);
    for (const level of [Level.OK, Level.WARN, Level.URGENT]) assert.deepEqual(mentionsFor(cfg.owners, level), [], `level ${level}`);
  });

  it("takes a key-level slack_id from owners.yaml (the owner is named, not mentioned)", async () => {
    const r = await runOnce(deps().d);
    const ci = r.evaluations.find((e) => e.watch.ref === "or_hash_ci")!.watch;
    assert.equal(ci.ownerSlackId, "U0CIOWNER");
    assert.equal(ci.owner, "team platform");
  });

  it("lists unowned keys in the AI spend digest text (not posted on its own)", async () => {
    const r = await runOnce(deps().d);
    const digest = formatDigest(r.evaluations, r.status, fixtureConfig(), NOW).text;
    assert.match(digest, /Unowned keys with spend: 1 \("docs-bot" \(id [^)]+\)\)/);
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
    assert.equal(h.posted.length, 6);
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
    assert.equal(logs.filter((l) => l.event === "dry_run_message").length, 6);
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
    mentions: { critical: [] },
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


/** The AI spend digest folds into the daily spend digest as one line (alert review, Dec 16, 2026). */
describe("the daily digest's AI keys line", () => {
  it("names the keys at WARN or above, worst first, by label, short id and owner when known", async () => {
    const r = await runOnce(deps().d);
    const line = formatAiKeysLine(r.evaluations)!;
    assert.match(line, /^AI keys at WARN or above \(\d+ of \d+\): (CRITICAL|URGENT|WARN) /);
    const hot = r.evaluations.filter((e) => e.watch.kind === "key" && e.level >= Level.WARN);
    assert.ok(hot.length > 0, "the fixtures have a key at WARN or above");
    for (const e of hot.slice(0, 5)) assert.ok(line.includes(`"${e.watch.name}"`), e.watch.name);
    assert.doesNotMatch(line, /SECRET|sk-or-/);
  });

  it("says none when every key is under WARN, and gives no line when no key is watched", () => {
    const ok = { watch: { kind: "key", platform: "openrouter", name: "quiet", ref: "quiethash0001", owner: null }, level: Level.OK, hoursLeft: null } as unknown as Parameters<typeof formatAiKeysLine>[0][number];
    assert.equal(formatAiKeysLine([ok]), "AI keys: none at WARN or above (1 watched)");
    assert.equal(formatAiKeysLine([]), null);
  });

  it("orders worst level first, then soonest to run dry, caps at 5 with 'and N more', and names the owner when known", () => {
    const ev = (name: string, level: LevelValue, hoursLeft: number | null, owner: string | null = null, platform: Platform = "openrouter"): Evaluation => ({
      watch: watch({ id: `${platform}#key#${name}`, platform, name, ref: `${name}-hash-0123456789`, owner }),
      level,
      reasons: [],
      burnPerDayUsd: null,
      hoursLeft,
      pctUsed: null,
      resetBeforeEmpty: false,
    });
    const evals = [
      ev("w-late", Level.WARN, 90),
      ev("u-none", Level.URGENT, null),
      ev("c-late", Level.CRITICAL, 20, "Robin"),
      ev("ok-key", Level.OK, 1),
      ev("u-soon", Level.URGENT, 5, null, "openai"),
      ev("c-soon", Level.CRITICAL, 2),
      ev("w-soon", Level.WARN, 10, "Sam"),
      ev("w-none", Level.WARN, null),
    ];
    assert.equal(
      formatAiKeysLine(evals),
      'AI keys at WARN or above (7 of 8): CRITICAL OpenRouter "c-soon" (id c-soon-hash-); CRITICAL OpenRouter "c-late" (id c-late-hash-), Robin; ' +
        'URGENT OpenAI "u-soon" (id u-soon-hash-); URGENT OpenRouter "u-none" (id u-none-hash-); WARN OpenRouter "w-soon" (id w-soon-hash-), Sam and 2 more',
    );
  });

  it("keeps the keys of the providers that read when one fails, and names the one that did not (no error text)", () => {
    const hot: Evaluation = { watch: watch({ name: "hot", ref: "hothash01234567" }), level: Level.WARN, reasons: [], burnPerDayUsd: null, hoursLeft: null, pctUsed: null, resetBeforeEmpty: false };
    assert.equal(formatAiKeysLine([hot], ["openai"]), 'AI keys at WARN or above (1 of 1): WARN OpenRouter "hot" (id hothash01234); not read: OpenAI');
    assert.equal(formatAiKeysLine([], ["openai", "openrouter"]), "AI keys: not read: OpenAI, OpenRouter");
    assert.equal(formatAiKeysLine([{ ...hot, level: Level.OK }], ["openai"]), "AI keys: none at WARN or above (1 watched); not read: OpenAI");
  });

  for (const [what, env, fail] of [
    ["its key env var is not set", { OPENROUTER_MANAGEMENT_KEY: KEY_ENV.OPENROUTER_MANAGEMENT_KEY }, null],
    ["its read fails (HTTP 500)", KEY_ENV, "api.openai.com"],
  ] as const) {
    it(`one provider failing (OpenAI: ${what}) leaves the other's keys on the line, and the log names the cause`, async () => {
      const logs: Record<string, unknown>[] = [];
      const kv: KvLike = { get: async () => null, put: async () => {} };
      const f = fakeFetch();
      if (fail) f.failPlatform(fail, 500);
      const lines = await aiKeysDigestLines({ config: fixtureSpendConfig(), env, kv, now: NOW, fetchImpl: f.fetch, sleep: noSleep, log: (m) => logs.push(m) });
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^AI keys at WARN or above \(\d+ of \d+\): CRITICAL OpenRouter "robin-learning-rescore"/);
      assert.match(lines[0], /; not read: OpenAI$/);
      assert.doesNotMatch(lines[0], /HTTP|env var|OPENAI_ADMIN_KEY/, "no error text on the Slack line");
      const failed = logs.filter((l) => l.event === "ai_keys_provider_failed");
      assert.equal(failed.length, 1, JSON.stringify(logs));
      assert.equal(failed[0].platform, "openai");
      assert.match(String(failed[0].error), fail ? /HTTP 500/ : /OPENAI_ADMIN_KEY is not set/);
      assert.ok(!JSON.stringify([lines, logs]).includes("SECRET"));
    });
  }

  it("reads the monitors once and writes nothing to the store (collect's digestLines hook)", async () => {
    const writes: string[] = [];
    const kv: KvLike = { get: async () => null, put: async (pk) => void writes.push(pk) };
    const f = fakeFetch();
    const lines = await aiKeysDigestLines({ config: fixtureSpendConfig(), env: KEY_ENV, kv, now: NOW, fetchImpl: f.fetch, sleep: noSleep, log: () => {} });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^AI keys/);
    assert.deepEqual(writes, [], "no snapshot, failure or alert level written");
    assert.ok(f.calls.some((u) => u.includes("openrouter.ai/api/v1/keys")));
  });
});
