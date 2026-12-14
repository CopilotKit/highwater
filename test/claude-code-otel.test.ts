/**
 * Claude Code usage over OTLP: the decoder (http/json and http/protobuf read the same), the increments (delta and
 * cumulative temporality, never counted twice), the ingest endpoint run as the real `highwater web` process on a real
 * local Postgres through a write-only ingest login (key, size, content type, logs refused, rate limit, duplicates), and
 * the Claude Team page's section (per-person rows for admins only, unattributed never below zero). SYNTHETIC data only.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { main } from "../src/cli.ts";
import { checkEnv, parseConfig, pushConnectors, pushEnvProblem } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, migrate, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { localToday } from "../src/local-day.ts";
import { claudeCodeSection } from "../src/dashboard/v2/claude-code.ts";
import { decodeJson, decodeProtobuf, OtlpDecodeError, type MetricsRequest } from "../src/connectors/claude-code/otlp.ts";
import { cumulativeKeys, toDelta, usageOf, type SeriesState } from "../src/connectors/claude-code/usage.ts";
import { bearerMatches, rateLimiter } from "../src/receive.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { claudeCodeExport, ns, toJson, toProtobuf } from "./otlp-wire.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, SESSION, signIn } from "./web-helpers.ts";

const TZ = "America/Los_Angeles";
/** What the connector does to one push: cumulative points to increments (receiver), then the usage in it (derive). */
const deriveUsage = (req: MetricsRequest, prior: Map<string, SeriesState>, tz: string, now: Date) => {
  const d = toDelta(req, prior);
  return { usage: usageOf([d.request], tz, now), state: d.state, stats: d.stats };
};
const START = "2026-12-12T17:00:00Z";
const ada = (cost: number, input: number, output: number, session = "s-1", model = "claude-opus-4-5") => ({ email: "ada@example.com", session, model, cost, tokens: { input, output } });

describe("OTLP decode: http/json and http/protobuf read the same", () => {
  it("D1: a Claude Code export decodes to the same request from either encoding", () => {
    const req = claudeCodeExport({ temporality: "delta", start: START, at: "2026-12-12T17:01:00Z", points: [ada(0.42, 1200, 340), { ...ada(0.05, 300, 20, "s-2", "claude-haiku-4-5"), email: "bea@example.com" }] });
    const fromJson = decodeJson(JSON.parse(toJson(req)));
    const fromPb = decodeProtobuf(toProtobuf(req));
    assert.deepEqual(fromPb, fromJson);
    assert.deepEqual(fromJson, req, "nothing lost: attributes, times, temporality and values");
  });

  it("D2: a body that is not a metrics request is refused with a reason, not a crash", () => {
    assert.throws(() => decodeJson([]), OtlpDecodeError);
    assert.throws(() => decodeJson({ resourceMetrics: "x" }), OtlpDecodeError);
    assert.throws(() => decodeProtobuf(Uint8Array.from([0x0a, 0x50, 0x01])), /truncated/);
    assert.deepEqual(decodeJson({}), { resources: [] });
  });
});

describe("Claude Code increments: delta and cumulative temporality", () => {
  const sum = (u: { metric: string; type: string; value: number }[], metric: string, type = "") => u.filter((x) => x.metric === metric && x.type === type).reduce((t, x) => t + x.value, 0);

  it("T1: delta (Claude Code's default): each export's points are the increments", () => {
    const a = deriveUsage(claudeCodeExport({ temporality: "delta", start: START, at: "2026-12-12T17:01:00Z", points: [ada(0.5, 100, 10)] }), new Map(), TZ, new Date());
    const b = deriveUsage(claudeCodeExport({ temporality: "delta", start: "2026-12-12T17:01:00Z", at: "2026-12-12T17:02:00Z", points: [ada(0.25, 50, 5)] }), new Map(), TZ, new Date());
    assert.equal(sum(a.usage, "cost") + sum(b.usage, "cost"), 0.75);
    assert.equal(sum(a.usage, "tokens", "input") + sum(b.usage, "tokens", "input"), 150);
    assert.equal(a.state.size, 0, "delta series keep no state");
    assert.deepEqual(a.usage.map((u) => [u.date, u.person, u.model]).sort()[0], ["2026-12-12", "ada@example.com", "claude-opus-4-5"]);
  });

  it("T2: cumulative: the increment is the new running total less the last one, per series; a resent or older point adds nothing", () => {
    let state = new Map<string, SeriesState>();
    let cost = 0;
    let input = 0;
    const exportAt = (at: string, points: ReturnType<typeof ada>[]) => {
      const req = claudeCodeExport({ temporality: "cumulative", start: START, at, points });
      const prior = new Map([...state].filter(([k]) => cumulativeKeys(req).includes(k)));
      const d = deriveUsage(req, prior, TZ, new Date());
      state = new Map([...state, ...d.state]);
      cost += sum(d.usage, "cost");
      input += sum(d.usage, "tokens", "input");
      return d;
    };
    exportAt("2026-12-12T17:01:00Z", [ada(0.5, 100, 10)]);
    exportAt("2026-12-12T17:02:00Z", [ada(1.25, 250, 30)]);
    // Two sessions of the same person and model are separate series.
    exportAt("2026-12-12T17:03:00Z", [ada(2.0, 400, 50), ada(0.1, 10, 1, "s-2")]);
    const stale = exportAt("2026-12-12T17:02:30Z", [ada(1.25, 250, 30)]);
    assert.equal(stale.stats.stale, 3, "an older point (cost, input, output) adds nothing");
    assert.equal(Math.round(cost * 100) / 100, 2.1, "the last running totals (2.00 + 0.10), not their sum (3.85)");
    assert.equal(input, 410);
    // A restarted process (new start time) starts its series over: its first point counts whole.
    const again = deriveUsage(claudeCodeExport({ temporality: "cumulative", start: "2026-12-12T18:00:00Z", at: "2026-12-12T18:01:00Z", points: [ada(0.3, 30, 3)] }), state, TZ, new Date());
    assert.equal(sum(again.usage, "cost"), 0.3);
    assert.equal(again.stats.restarted, 3);
  });

  it("T3: the day is the point's local day (org time zone): 4:30 PM PST on Dec 12 is Dec 12, 00:30 UTC Dec 13 too", () => {
    const d = deriveUsage(claudeCodeExport({ temporality: "delta", start: "2026-12-13T00:29:00Z", at: "2026-12-13T00:30:00Z", points: [ada(1, 1, 1)] }), new Map(), TZ, new Date());
    assert.deepEqual([...new Set(d.usage.map((u) => u.date))], ["2026-12-12"]);
    assert.equal(ns("1970-01-01T00:00:01Z"), "1000000000");
  });
});

describe("ingest key and rate limit", () => {
  const KEY = "k".repeat(40);
  it("K1: only 'Bearer <the key>' matches", () => {
    assert.ok(bearerMatches(`Bearer ${KEY}`, KEY));
    assert.ok(bearerMatches(`bearer ${KEY}`, KEY));
    for (const h of [undefined, "", KEY, `Bearer ${KEY}x`, `Bearer ${KEY.slice(1)}`, `Basic ${KEY}`, "Bearer "]) assert.equal(bearerMatches(h, KEY), false, String(h));
    assert.equal(bearerMatches("Bearer ", ""), false, "an empty key never matches");
  });

  it("K2: the limiter takes a burst of N, then refills N a minute", () => {
    let t = 0;
    const take = rateLimiter(3, () => t);
    assert.deepEqual([take().ok, take().ok, take().ok, take().ok], [true, true, true, false]);
    assert.equal(take().retryAfterS, 20);
    t += 20_000;
    assert.equal(take().ok, true);
  });

  it("K3: a claude-code connector takes pushes only with its ingest key (32+ characters) and database login, on the web service only; billed must name a service", () => {
    const c = parseConfig(BASE_YAML);
    const [k] = pushConnectors(c);
    assert.equal(pushEnvProblem(k, {}), "env vars not set: HIGHWATER_OTLP_KEY, OTLP_DATABASE_URL");
    assert.match(pushEnvProblem(k, { HIGHWATER_OTLP_KEY: "short", OTLP_DATABASE_URL: "x" }) ?? "", /at least 32/);
    assert.equal(pushEnvProblem(k, { HIGHWATER_OTLP_KEY: KEY, OTLP_DATABASE_URL: "x" }), null);
    assert.deepEqual(checkEnv(c, { TEST_BREX_TOKEN: "x" }).filter((i) => i.path.includes("claude-code")), [], "the collector does not need them");
    assert.throws(() => parseConfig(BASE_YAML.replace("billed: { service: claude-team", "billed: { service: nope")), /connectors\.claude-code\.billed\.service/);
  });
});

const BASE_YAML = `
version: 1
org: { name: Example Co, time_zone: ${TZ} }
connectors:
  cards: { type: brex, auth: { token_env: TEST_BREX_TOKEN }, merchants: [{ match: "^anthropic", service: claude-team, items: [{ match: ".", name: Claude Team extra usage }] }] }
  claude-code: { type: claude-code, max_body_bytes: 4096, billed: { service: claude-team, item: Claude Team extra usage } }
services:
  claude-team: { name: Claude subscriptions, category: ai-api, cost_type: card, primary_connector: cards }
`;

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..");
const INGEST_ROLE = "highwater_otlp_test";
const INGEST_PASSWORD = "local-test-only";
const KEY = "synthetic-ingest-key-0123456789abcdef"; // gitleaks:allow (synthetic)

/** The ingest login as deploy/README.md creates it ("Push ingest login"): these grants, held to its connector's rows. */
async function ingestLogin(db: Db, url: string): Promise<string> {
  await db.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${INGEST_ROLE}') then create role ${INGEST_ROLE} login password '${INGEST_PASSWORD}'; end if; end $$`);
  await db.query(`grant usage on schema public to ${INGEST_ROLE}`);
  await db.query(`grant select, insert, update on raw_record, push_state, reported_usage to ${INGEST_ROLE}`);
  for (const t of ["raw_record", "push_state", "reported_usage"]) {
    await db.query(`alter table ${t} enable row level security`);
    await db.query(`drop policy if exists everyone on ${t}; create policy everyone on ${t} using (true) with check (true)`);
    await db.query(`drop policy if exists push_only on ${t}; create policy push_only on ${t} as restrictive to ${INGEST_ROLE} using (connector = 'claude-code') with check (connector = 'claude-code')`);
  }
  const u = new URL(url);
  u.username = INGEST_ROLE;
  u.password = INGEST_PASSWORD;
  return u.toString();
}

/** `highwater web` as deployed, with web.otlp, on a free port; resolves once it logs web_listening. */
async function webProcess(dir: string, env: Record<string, string>, perMinute: number): Promise<{ url: string; logs: Record<string, unknown>[]; child: ChildProcess }> {
  const cfg = join(dir, `highwater-${perMinute}.yaml`);
  await writeFile(cfg, `${BASE_YAML.replace("max_body_bytes: 4096", `max_body_bytes: 4096, requests_per_minute: ${perMinute}`)}storage: { database_url_env: TEST_WEB_DB }\n`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["src/cli.ts", "web"], { cwd: ENGINE, env: { PATH: process.env.PATH ?? "", HIGHWATER_CONFIG: cfg, PORT: String(port), ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const logs: Record<string, unknown>[] = [];
  let err = "";
  child.stderr?.on("data", (b: Buffer) => (err += b.toString()));
  await new Promise<void>((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error(`web did not start: ${err}`)), 15_000);
    child.stdout?.on("data", (b: Buffer) => {
      buf += b.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line) as Record<string, unknown>;
          logs.push(m);
          if (m.event === "web_listening") {
            clearTimeout(t);
            resolve();
          }
        } catch {
          // not a log line
        }
      }
    });
    child.on("exit", (code) => reject(new Error(`web exited ${code}: ${err}`)));
  });
  return { url: `http://127.0.0.1:${port}`, logs, child };
}

describe("POST /otlp/v1/metrics: the real web process on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let web: Awaited<ReturnType<typeof webProcess>>;
  let limited: Awaited<ReturnType<typeof webProcess>>;
  let dir: string;
  /** A request, then its otlp_request log line (the child process writes it just after answering). */
  const settled = async (p: Promise<Response>, w = web): Promise<Response> => {
    const before = w.logs.filter((l) => l.event === "push_request").length;
    const r = await p;
    for (let i = 0; i < 200 && w.logs.filter((l) => l.event === "push_request").length === before; i++) await new Promise((ok) => setTimeout(ok, 10));
    return r;
  };
  const post = (path: string, body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string>) => settled(fetch(`${web.url}${path}`, { method: "POST", body, headers }));
  const authed = (type: string) => ({ authorization: `Bearer ${KEY}`, "content-type": type });
  const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table} where connector = 'claude-code'`)).rows[0].n;
  const totals = async () =>
    Object.fromEntries((await db.query<{ k: string; v: number }>("select metric || ':' || type || ':' || person || ':' || model as k, sum(value)::float8 as v from reported_usage group by 1 order by 1")).rows.map((r) => [r.k, Number(r.v)]));
  const lastLog = () => web.logs.filter((l) => l.event === "push_request").at(-1);

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    const ingestUrl = await ingestLogin(db, URL_!);
    dir = await mkdtemp(join(tmpdir(), "hw-otel-"));
    const env = { TEST_WEB_DB: URL_!, HIGHWATER_OTLP_KEY: KEY, OTLP_DATABASE_URL: ingestUrl };
    web = await webProcess(dir, env, 1000);
    limited = await webProcess(dir, env, 2);
  });
  after(async () => {
    web?.child.kill();
    limited?.child.kill();
    await db?.end();
  });

  const exportOne = (at: string, cost: number) => claudeCodeExport({ temporality: "delta", start: START, at, points: [ada(cost, 100, 10)] });

  it("E0: without the push env vars the web still starts: one warning, and the push path answers 503", async () => {
    const bare = await webProcess(dir, { TEST_WEB_DB: URL_! }, 3);
    try {
      const warn = bare.logs.filter((l) => l.event === "push_disabled");
      assert.equal(warn.length, 1);
      assert.deepEqual([warn[0].connector, warn[0].reason], ["claude-code", "env vars not set: HIGHWATER_OTLP_KEY, OTLP_DATABASE_URL"]);
      const r = await fetch(`${bare.url}/otlp/v1/metrics`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" } });
      assert.equal(r.status, 503);
      assert.equal((await fetch(`${bare.url}/livez`)).status, 200);
      assert.equal(await count("raw_record"), 0);
    } finally {
      bare.child.kill();
    }
  });

  it("E1: no key or a wrong key is 401 and stores nothing; the key is never logged", async () => {
    const body = toJson(exportOne("2026-12-12T17:01:00Z", 1));
    assert.equal((await post("/otlp/v1/metrics", body, { "content-type": "application/json" })).status, 401);
    assert.equal(lastLog()?.reason, "no_key");
    const wrong = await post("/otlp/v1/metrics", body, { authorization: `Bearer ${KEY}x`, "content-type": "application/json" });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("www-authenticate"), "Bearer");
    assert.equal(lastLog()?.reason, "wrong_key");
    assert.equal(await count("raw_record"), 0);
    assert.ok(!JSON.stringify(web.logs).includes(KEY), "the key is not in any log line");
  });

  it("E2: a body over max_body_bytes is 413, by its Content-Length, by its stream, and after gunzip (a gzip bomb)", async () => {
    const big = JSON.stringify({ resourceMetrics: [], pad: "x".repeat(5000) });
    assert.equal((await post("/otlp/v1/metrics", big, authed("application/json"))).status, 413);
    assert.deepEqual([lastLog()?.outcome, lastLog()?.max], ["too_large", 4096]);
    // Sent chunked (no Content-Length): cut off while reading.
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const chunked = await settled(fetch(`${web.url}/otlp/v1/metrics`, { method: "POST", body: stream, headers: authed("application/json"), duplex: "half" } as RequestInit));
    assert.equal(chunked.status, 413);
    const bomb = gzipSync(Buffer.from(big));
    assert.ok(bomb.length < 4096, "small on the wire");
    assert.equal((await post("/otlp/v1/metrics", bomb, { ...authed("application/json"), "content-encoding": "gzip" })).status, 413);
    assert.equal(lastLog()?.gzip, true);
    assert.equal(await count("raw_record"), 0);
  });

  it("E3: metrics only: the logs and traces endpoints are 404 even with the key, and nothing is read or stored", async () => {
    const prompt = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: "a synthetic prompt" } }] }] }] });
    for (const path of ["/otlp/v1/logs", "/otlp/v1/traces", "/otlp/v1/metrics/x"]) {
      assert.equal((await post(path, prompt, authed("application/json"))).status, 404, path);
      assert.equal(lastLog()?.outcome, "not_accepted");
    }
    assert.equal((await settled(fetch(`${web.url}/otlp/v1/metrics`))).status, 405);
    assert.equal((await post("/otlp/v1/metrics", "x", authed("text/plain"))).status, 415);
    assert.equal((await post("/otlp/v1/metrics", "{not json", authed("application/json"))).status, 400);
    assert.equal(await count("raw_record"), 0);
    assert.ok(!JSON.stringify(web.logs).includes("synthetic prompt"));
  });

  it("E4: http/json delta: 200 '{}', stored raw once and counted once; the same request again is a duplicate", async () => {
    const body = toJson(exportOne("2026-12-12T17:01:00Z", 0.5));
    const r = await post("/otlp/v1/metrics", body, authed("application/json"));
    assert.equal(r.status, 200, JSON.stringify(lastLog()));
    assert.equal(await r.text(), "{}");
    assert.equal(lastLog()?.outcome, "stored");
    const again = await post("/otlp/v1/metrics", body, authed("application/json"));
    assert.equal(again.status, 200);
    assert.equal(lastLog()?.outcome, "duplicate");
    assert.equal(await count("raw_record"), 1);
    assert.deepEqual(await totals(), {
      "cost::ada@example.com:claude-opus-4-5": 0.5,
      "tokens:input:ada@example.com:claude-opus-4-5": 100,
      "tokens:output:ada@example.com:claude-opus-4-5": 10,
    });
    const day = (await db.query<{ day: string }>("select to_char(day, 'YYYY-MM-DD') as day from reported_usage limit 1")).rows[0].day;
    assert.equal(day, "2026-12-12");
  });

  it("E5: http/protobuf (gzip) cumulative from a second person: the running totals, never their sum, and a resent older export adds nothing", async () => {
    const bea = (cost: number, input: number) => ({ email: "bea@example.com", session: "s-9", model: "claude-haiku-4-5", cost, tokens: { input } });
    const send = async (at: string, cost: number, input: number) => {
      const body = gzipSync(toProtobuf(claudeCodeExport({ temporality: "cumulative", start: START, at, points: [bea(cost, input)] })));
      const r = await post("/otlp/v1/metrics", body, { ...authed("application/x-protobuf"), "content-encoding": "gzip" });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), "application/x-protobuf");
      return lastLog();
    };
    await send("2026-12-12T17:01:00Z", 0.2, 1000);
    await send("2026-12-12T17:02:00Z", 0.7, 3000);
    const old = await send("2026-12-12T17:01:30Z", 0.5, 2000);
    assert.equal((old?.usage as { stale: number }).stale, 2);
    const t = await totals();
    assert.equal(t["cost::bea@example.com:claude-haiku-4-5"], 0.7);
    assert.equal(t["tokens:input:bea@example.com:claude-haiku-4-5"], 3000);
    assert.equal(t["cost::ada@example.com:claude-opus-4-5"], 0.5, "the first person is untouched");
    assert.equal(await count("push_state"), 2, "two cumulative series (cost, input tokens)");
  });

  it("E6: the rate limit answers 429 with Retry-After once requests_per_minute is used up", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await settled(fetch(`${limited.url}/otlp/v1/metrics`, { method: "POST", body: "{}", headers: authed("application/json") }), limited)).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    const last = limited.logs.filter((l) => l.event === "push_request").at(-1);
    assert.equal(last?.outcome, "rate_limited");
  });

  it("E7: the ingest login writes its own connector's rows and nothing else", async () => {
    await db.query("insert into raw_record (connector, kind, key, day, payload, hash) values ('cards', 'brex.transaction', 't1', '2026-12-12', '{}', 'h')");
    const ingest = connect(await ingestLogin(db, URL_!));
    try {
      await assert.rejects(ingest.query("select count(*) from spend_fact"), /permission denied/);
      await assert.rejects(ingest.query("delete from reported_usage"), /permission denied/);
      assert.equal((await ingest.query("select * from raw_record where connector = 'cards'")).rowCount, 0, "another connector's raw records are invisible");
      assert.equal((await ingest.query("update raw_record set payload = '{}' where connector = 'cards'")).rowCount, 0, "and cannot be changed");
      await assert.rejects(ingest.query("insert into raw_record (connector, kind, key, day, payload, hash) values ('cards', 'x', 'y', null, '{}', 'h')"), /row-level security/);
    } finally {
      await ingest.end();
    }
  });

  it("E8: rederive rebuilds the same reported usage from the raw store alone", async () => {
    const before = await totals();
    await db.query("delete from reported_usage");
    const code = await main(["rederive", "--source", "claude-code"], { HIGHWATER_CONFIG: join(dir, "highwater-1000.yaml"), TEST_WEB_DB: URL_! }, new Date());
    assert.equal(code, 0);
    assert.deepEqual(await totals(), before);
  });
});

describe("Claude Team page: Claude Code by person → model", () => {
  it("S1: unattributed is billed minus reported, never below zero; an admin gets people, anyone else only models", () => {
    const rows = [
      { person: "ada@example.com", model: "m1", metric: "cost" as const, type: "", value: 30 },
      { person: "ada@example.com", model: "m1", metric: "tokens" as const, type: "input", value: 5 },
      { person: "bea@example.com", model: "m2", metric: "cost" as const, type: "", value: 10 },
    ];
    const s = claudeCodeSection(rows, 100, true);
    assert.deepEqual([s.reported, s.unattributed, s.over], [40, 60, null]);
    assert.deepEqual(s.people?.map((p) => [p.email, p.cost]), [["ada@example.com", 30], ["bea@example.com", 10]]);
    const over = claudeCodeSection(rows.map((r) => ({ ...r, person: null })), 25, false);
    assert.deepEqual([over.unattributed, over.over, over.people], [0, 15, null]);
    assert.deepEqual(over.models.map((m) => [m.model, m.cost, m.tokenTotal]), [["m1", 30, 5], ["m2", 10, 0]]);
  });
});

describe("Claude Team page on Postgres, behind the real login", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let a: Awaited<ReturnType<typeof app>>;
  let issuer: Awaited<ReturnType<typeof fakeIssuer>>;
  const ADMIN = "alex@example.com";
  const MEMBER = "sam@example.com";
  const page = async (cookie: string) => {
    const r = await get(`${a.url}/service?id=claude-team`, cookie);
    return { status: r.status, body: await r.text() };
  };
  let today = "";

  const seed = async (billed: number) => {
    await db.query("delete from reported_usage; delete from spend_fact");
    const fact: FactInput = { service: "claude-team", date: today, kind: "usage", basis: "charge", path: [{ kind: "card", id: "card-1", name: "Team card" }, { kind: "other", id: "claude-team-extra", name: "Claude Team extra usage" }], list: billed, discount: 0, net: billed, currency: "USD", quantity: null, unit: null };
    await upsertFacts(db, "cards", "card", [fact], 2, today);
    await db.query(
      `insert into reported_usage (connector, day, person, model, metric, type, value) values
       ('claude-code', $1, 'ada@example.com', 'claude-opus-4-5', 'cost', '', 30), ('claude-code', $1, 'ada@example.com', 'claude-opus-4-5', 'tokens', 'input', 120000),
       ('claude-code', $1, 'bea@example.com', 'claude-haiku-4-5', 'cost', '', 10)`,
      [today],
    );
  };

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    const config = parseConfig(BASE_YAML);
    await syncRegistry(db, config);
    today = localToday(new Date(), TZ);
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: BASE_YAML, authorizedUsers: [ADMIN, MEMBER], authorizedAdmins: [ADMIN] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });

  it("G1: an admin sees each person and their models; a member sees per-model totals and no email anywhere", async () => {
    await seed(100);
    const { res } = await login(a);
    const adminCookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
    const admin = await page(adminCookie);
    assert.equal(admin.status, 200);
    assert.match(admin.body, /Claude Code by person → model/);
    assert.match(admin.body, /data-person="ada@example.com"/);
    assert.match(admin.body, /data-person="bea@example.com"/);
    assert.match(admin.body, /data-unattributed="60.00"/);

    const member = await page(await signIn(a, issuer, MEMBER));
    assert.equal(member.status, 200);
    assert.match(member.body, /Claude Code by person → model/);
    assert.match(member.body, /data-model="claude-opus-4-5"/);
    assert.match(member.body, /data-unattributed="60.00"/);
    assert.doesNotMatch(member.body, /data-person/);
    assert.ok(!member.body.includes("ada@example.com") && !member.body.includes("bea@example.com"), "no email on a member's page");
    const logs = a.logs.filter((l) => l.event === "web_claude_code");
    assert.deepEqual(logs.map((l) => [l.admin, l.people]), [[true, 2], [false, null]]);
  });

it("G4: the section is shared, so its heading has no [admin] tag; the per-person column an admin alone gets is tagged, in a full load and the swap fetch", async () => {
  const TAG = ' <span class="tag adm"><span aria-hidden="true">[admin]</span><span class="sr">admin only</span></span>';
  const tags = (body: string) => body.split('class="tag adm"').length - 1;
  const swapped = async (cookie: string) => (await fetch(`${a.url}/service?id=claude-team`, { redirect: "manual", headers: { cookie, "X-Highwater-Swap": "1" } })).text();
  await seed(100);
  const { res } = await login(a);
  const adminCookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  const memberCookie = await signIn(a, issuer, MEMBER);
  for (const swap of [false, true]) {
    const admin = swap ? await swapped(adminCookie) : (await page(adminCookie)).body;
    assert.match(admin, /<h2>Claude Code by person → model, [^<]*<\/h2>/, `the shared heading: no tag${swap ? " (swap)" : ""}`);
    assert.ok(admin.includes(`<th>Person / model${TAG}</th>`), `the per-person column's label is tagged${swap ? " (swap)" : ""}`);
    assert.equal(tags(admin), 1, "tagged once");
    const member = swap ? await swapped(memberCookie) : (await page(memberCookie)).body;
    assert.ok(member.includes("<th>Model</th>") && tags(member) === 0 && !member.includes("[admin]"), `a member: per-model rows, no tag${swap ? " (swap)" : ""}`);
  }
  // An admin with no reported usage: no table, so no per-person column and no tag.
  await db.query("delete from reported_usage");
  for (const swap of [false, true]) {
    const empty = swap ? await swapped(adminCookie) : (await page(adminCookie)).body;
    assert.match(empty, /Claude Code by person → model/, "the section is still there");
    assert.ok(!empty.includes("data-person") && tags(empty) === 0 && !empty.includes("[admin]"), `no usage: no tag${swap ? " (swap)" : ""}`);
  }
});

  it("G2: when Claude Code reported more than was billed, unattributed is $0 with a note, and it is logged", async () => {
    await seed(25);
    const { res } = await login(a);
    const p = await page(cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] }));
    assert.match(p.body, /data-unattributed="0.00"/);
    assert.match(p.body, /data-over="15.00"/);
    assert.match(p.body, /reported \$15 more than was billed/);
    const over = a.logs.filter((l) => l.event === "claude_code_over_billed").at(-1);
    assert.deepEqual([over?.reported, over?.billed, over?.over], [40, 25, 15]);
  });

  it("G3: another service's page has no Claude Code section", async () => {
    const { res } = await login(a);
    const p = await get(`${a.url}/service?id=nope`, cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] }));
    assert.doesNotMatch(await p.text(), /Claude Code by person/);
  });
});
