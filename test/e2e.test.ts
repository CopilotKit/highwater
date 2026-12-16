import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { UsageItem } from "../src/connectors/github/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, loadContributors, migrate, migrationFiles, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { LogOutputs, SlackOutputs } from "../src/outputs/sinks.ts";
import { backtestReport } from "../src/spend/backtest.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays, isoDay } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";

/**
 * End to end on a real Postgres: synthetic GitHub billing for Oct 1 - Dec 12 goes through the GitHub
 * connector, the database, the checks, the alert life cycle and the outputs. Runs when
 * TEST_DATABASE_URL is set (CI starts a Postgres service); skipped otherwise.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/** These suites drop schema public. Refuse any database whose name does not end in _test. */
function refuseUnlessTestDatabase(url: string): void {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!/_test$/.test(name)) throw new Error(`refusing to drop schema public in database "${name}": TEST_DATABASE_URL must name a database ending in _test`);
}

const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner, git_lfs: ci-storage } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci, check_kinds: [repo, sku] }
  ci-storage: { name: CI storage, category: ci, primary_connector: ci }
alerts: { default_route: alerts }
outputs: { slack: { channels: { alerts: { webhook_env: TEST_SLACK } } }, digest: { time: "07:05" } }
`);

/** A synthetic ramp shaped like a real incident: quiet, then a big runner in a new repo, then a large spike. */
function day(d: string): UsageItem[] {
  const n = Date.parse(`${d}T00:00:00Z`);
  const wobble = [1, 1.1, 0.9, 1.05, 0.95, 1.2, 0.8][new Date(n).getUTCDay()];
  const items: UsageItem[] = [
    { date: `${d}T00:00:00Z`, product: "actions", sku: "Actions Linux", quantity: 10000, unitType: "Minutes", pricePerUnit: 0.006, grossAmount: 60 * wobble, discountAmount: 30 * wobble, netAmount: 30 * wobble, repositoryName: "web" },
    { date: `${d}T00:00:00Z`, product: "actions", sku: "Actions Linux", quantity: 8000, unitType: "Minutes", pricePerUnit: 0.006, grossAmount: 48 * wobble, discountAmount: 24 * wobble, netAmount: 24 * wobble, repositoryName: "docs" },
    { date: `${d}T00:00:00Z`, product: "git_lfs", sku: "Git LFS storage", quantity: 100, unitType: "GigabyteHours", pricePerUnit: 0.01, grossAmount: 1, discountAmount: 0, netAmount: 1, repositoryName: "assets" },
  ];
  if (d >= "2026-11-08") {
    const k = d >= "2026-12-10" ? (d === "2026-12-10" || d === "2026-12-13" ? 60 : 8) : d >= "2026-11-20" ? 25 : 3;
    // A discount hides most of it at first, as it did in real life.
    const gross = 100 * k;
    const disc = d < "2026-11-10" ? gross * 0.95 : gross * 0.05;
    items.push({ date: `${d}T00:00:00Z`, product: "actions", sku: "Actions Linux 16-core", quantity: gross / 0.042, unitType: "Minutes", pricePerUnit: 0.042, grossAmount: gross, discountAmount: disc, netAmount: gross - disc, repositoryName: "api" });
  }
  return items;
}

function usageFor(year: number, month: number, until: string): UsageItem[] {
  const out: UsageItem[] = [];
  for (let d = `${year}-${String(month).padStart(2, "0")}-01`; d.slice(5, 7) === String(month).padStart(2, "0") && d <= until; d = addDays(d, 1)) out.push(...day(d));
  return out;
}

function fakeGithub(until: string, posted: string[]): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    if (u.host === "hooks.example.invalid") {
      posted.push(JSON.parse(init!.body!).text);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    const items = usageFor(Number(u.searchParams.get("year")), Number(u.searchParams.get("month")), until);
    return { ok: true, status: 200, json: async () => ({ usageItems: items }) };
  };
}

const env = { TEST_GH_TOKEN: "placeholder-token", DATABASE_URL: "unused", TEST_SLACK: "https://hooks.example.invalid/x" };

describe("end to end on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("backfills, finds the ramp on its first list-price day, posts once, and totals match the source", async () => {
    const posted: string[] = [];
    const now = new Date("2026-12-12T21:00:00Z"); // 1 PM PST
    const logs: Record<string, unknown>[] = [];
    const outputs = new SlackOutputs(new Map([["alerts", env.TEST_SLACK]]), fakeGithub("2026-12-12", posted), (m) => logs.push(m), async () => {});
    const s = await collectOnce({ config: CONFIG, db, env, now, fetchImpl: fakeGithub("2026-12-12", posted), log: (m) => logs.push(m), outputs, notion: null });
    assert.equal(s.good, true);
    assert.deepEqual(s.sources.map((x) => x.state), ["ok"]);

    // Totals in the database equal the synthetic source, per month.
    for (const [y, m] of [[2026, 10], [2026, 11], [2026, 12]]) {
      const src = usageFor(y, m, "2026-12-12").filter((i) => i.product === "actions");
      const want = src.reduce((a, i) => a + i.netAmount, 0);
      const got = (await db.query<{ s: number }>("select coalesce(sum(net_amount), 0) as s from spend_fact where service_id = 'ci-runner' and to_char(day, 'YYYY-MM') = $1", [`${y}-${String(m).padStart(2, "0")}`])).rows[0].s;
      assert.ok(Math.abs(got - want) < 0.01, `${y}-${m}: ${got} vs ${want}`);
    }

    const spike = (await db.query<{ opened_on: string; peak_level: number; state: string }>("select opened_on, peak_level, state from alert where check_name = 'spike' and scope_key = 'service:ci-runner'")).rows;
    assert.equal(spike.length, 1);
    // Nov 8: $300 at list price over a ~$108 usual day. On net ($15 over $54) it would not have fired.
    assert.equal(spike[0].opened_on, "2026-11-08");
    assert.equal(spike[0].peak_level, 3);
    assert.equal(spike[0].state, "open");
    const spikePosts = posted.filter((t) => /Spike: CI runner: /.test(t));
    assert.equal(spikePosts.length, 1);
    assert.match(spikePosts[0], /Open since Nov 8/);
    assert.match(spikePosts[0], /Top contributor: (repo api|sku Actions Linux 16-core)/);
    // The first live run posts the go-live summary instead of that day's digest; the backtest agrees with the alert.
    assert.equal(s.digest, false);
    assert.equal(posted.filter((t) => /^\*highwater is live\*/.test(t)).length, 1);
    const report = await backtestReport(db, CONFIG, { scope: "service:ci-runner", from: null, to: "2026-12-12" });
    assert.match(report, /spike: opened Nov 8, peak CRITICAL/);
    assert.match(report, /2026-12-10 .* CRITICAL/);
  });

  it("does not repeat itself an hour later, nor on the next local day while critical (no nightly repeat)", async () => {
    const posted: string[] = [];
    const mk = (now: Date, until: string) => collectOnce({ config: CONFIG, db, env, now, fetchImpl: fakeGithub(until, posted), log: () => {}, outputs: new SlackOutputs(new Map([["alerts", env.TEST_SLACK]]), fakeGithub(until, posted), () => {}, async () => {}), notion: null, force: true });
    const repeats = () => posted.filter((t) => /^\*(WARN|URGENT|CRITICAL)\* Spike: CI runner[: (]/.test(t)).length;
    await mk(new Date("2026-12-12T22:00:00Z"), "2026-12-12");
    assert.equal(posted.filter((t) => /Spike: CI runner[: (]/.test(t)).length, 0);
    // Dec 13 (a UTC billing day) is critical so far today, and it is a new local day: no repeat (alert review, Dec 16, 2026).
    await mk(new Date("2026-12-13T16:00:00Z"), "2026-12-13");
    assert.equal(repeats(), 0);
    await mk(new Date("2026-12-13T17:00:00Z"), "2026-12-13");
    assert.equal(repeats(), 0);
  });

  it("keeps the old value when the vendor revises a day", async () => {
    const lastRev = (await db.query<{ id: number }>("select coalesce(max(id), 0)::int as id from spend_fact_revision")).rows[0].id;
    const revised: FetchLike = async (url, init) => {
      const r = await fakeGithub("2026-12-13", [])(url, init);
      const body = (await r.json()) as { usageItems: UsageItem[] };
      for (const i of body.usageItems) if (i.date.startsWith("2026-12-11") && i.repositoryName === "web") i.netAmount += 5;
      return { ok: true, status: 200, json: async () => body };
    };
    await collectOnce({ config: CONFIG, db, env, now: new Date("2026-12-13T17:00:00Z"), fetchImpl: revised, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, force: true });
    // Exactly one revision: the Dec 11 "web" fact. It keeps the old net, and the fact holds the new one.
    const was = day("2026-12-11").find((i) => i.repositoryName === "web")!.netAmount;
    const rev = (await db.query<{ day: string; old_net: number; new_net: number; net_amount: number }>(
      "select f.day, r.old_net, r.new_net, f.net_amount from spend_fact_revision r join spend_fact f on f.id = r.fact_id where r.id > $1",
      [lastRev],
    )).rows;
    assert.equal(rev.length, 1);
    assert.equal(rev[0].day, "2026-12-11");
    assert.ok(Math.abs(rev[0].old_net - was) < 0.000001, `old_net ${rev[0].old_net} vs ${was}`);
    assert.ok(Math.abs(rev[0].new_net - (was + 5)) < 0.000001, `new_net ${rev[0].new_net} vs ${was + 5}`);
    assert.ok(Math.abs(rev[0].net_amount - (was + 5)) < 0.000001, `net_amount ${rev[0].net_amount} vs ${was + 5}`);
  });

  it("dry run logs messages and posts nothing", async () => {
    const logs: Record<string, unknown>[] = [];
    const out = new LogOutputs((m) => logs.push(m));
    await db.query("delete from alert");
    await collectOnce({ config: CONFIG, db, env, now: new Date("2026-12-13T18:00:00Z"), fetchImpl: fakeGithub("2026-12-13", []), log: () => {}, outputs: out, notion: null, force: true });
    assert.ok(out.messages.some((m) => /Spike: CI runner: /.test(m.text)));
    assert.ok(logs.length > 0 && logs.every((l) => l.event === "message_not_sent"));
    // Nothing is marked as sent in a dry run.
    assert.equal((await db.query("select 1 from alert where last_sent_day is not null")).rows.length, 0);
  });
});

/** One usage fact for a repo of a service. */
function fact(service: string, repo: string, date: string, net: number): FactInput {
  return { service, date, kind: "usage", basis: "usage", path: [{ kind: "repo", id: repo, name: repo }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null };
}

const SMALL_CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
`);

describe("the store on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const logs: Record<string, unknown>[] = [];
  const log = (m: Record<string, unknown>) => logs.push(m);
  const fresh = () => db.query("drop schema if exists public cascade; create schema public");
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await fresh();
  });
  after(async () => db?.end());

  it("keeps the original error and pg code when a migration loses its connection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "highwater-mig-"));
    await writeFile(join(dir, "001_kill.sql"), "select pg_terminate_backend(pg_backend_pid());");
    const err = await migrate(db, dir).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof Error, "migrate rejects");
    assert.match(err.message, /migration 001_kill\.sql failed/);
    assert.equal((err as Error & { code?: string }).code, "57P01");
    assert.ok(err.cause instanceof Error, "the pg error is kept as the cause");
  });

  it("applies each migration once when two processes migrate at the same time", async () => {
    await fresh();
    const [a, b] = await Promise.all([migrate(db, MIGRATIONS, log), migrate(db, MIGRATIONS, log)]);
    assert.deepEqual([...a, ...b], await migrationFiles(MIGRATIONS));
    const m = logs.filter((l) => l.event === "migrated");
    assert.equal(m.length, 2);
    assert.ok(m.every((l) => Array.isArray(l.applied) && typeof l.ms === "number"));
  });

  it("rolls back new services and contributors with the facts", async () => {
    await syncRegistry(db, CONFIG); // the uncategorized category that new services point at
    logs.length = 0;
    const bad: FactInput = { ...fact("svc-rollback", "repo-x", "2026-12-01", 3), kind: "bogus" as FactInput["kind"] };
    await assert.rejects(upsertFacts(db, "ci", "metered", [bad], 2, "2026-12-02", { log }));
    assert.equal((await db.query("select 1 from service where id = 'svc-rollback'")).rows.length, 0);
    assert.equal((await db.query("select 1 from contributor where service_id = 'svc-rollback'")).rows.length, 0);
    const w = logs.find((l) => l.event === "facts_written");
    assert.equal(w?.outcome, "rollback");
    assert.equal(w?.connector, "ci");
  });

  it("rejects a fact with an empty contributor path and keeps the others", async () => {
    logs.length = 0;
    const empty: FactInput = { ...fact("svc-a", "repo-a", "2026-12-01", 4), path: [] };
    const r = await upsertFacts(db, "ci", "metered", [fact("svc-a", "repo-a", "2026-12-01", 2), empty], 2, "2026-12-02", { log });
    assert.equal(r.inserted, 1);
    assert.equal(r.rejected, 1);
    assert.equal((await db.query("select 1 from spend_fact where service_id = 'svc-a'")).rows.length, 1);
    const rej = logs.find((l) => l.event === "fact_rejected");
    assert.equal(rej?.service, "svc-a");
    assert.equal(rej?.day, "2026-12-01");
    assert.match(String(rej?.reason), /empty contributor path/);
    const w = logs.find((l) => l.event === "facts_written");
    assert.equal(w?.outcome, "commit");
    assert.equal(w?.rows, 1);
  });

  it("zeroes facts the vendor no longer reports in the read window, with a revision", async () => {
    const win = { from: "2026-12-05", to: "2026-12-06" };
    await upsertFacts(db, "ci", "metered", [fact("svc-b", "repo-a", "2026-12-05", 10), fact("svc-b", "repo-b", "2026-12-05", 5), fact("svc-b", "repo-b", "2026-12-04", 7)], 2, "2026-12-06", { window: { from: "2026-12-04", to: "2026-12-06" } });
    const r = await upsertFacts(db, "ci", "metered", [fact("svc-b", "repo-a", "2026-12-05", 10)], 2, "2026-12-06", { window: win });
    assert.equal(r.removed, 1);
    const rows = (await db.query<{ path_key: string; day: string; net_amount: number; list_amount: number }>(
      "select c.path_key, f.day, f.net_amount, f.list_amount from spend_fact f join contributor c on c.id = f.contributor_id where f.service_id = 'svc-b' order by c.path_key, f.day",
    )).rows;
    assert.deepEqual(rows.map((x) => [x.path_key, x.day, x.net_amount, x.list_amount]), [
      ["repo-a", "2026-12-05", 10, 10],
      ["repo-b", "2026-12-04", 7, 7], // outside the window: kept
      ["repo-b", "2026-12-05", 0, 0],
    ]);
    const rev = (await db.query<{ old_net: number; new_net: number }>(
      "select r.old_net, r.new_net from spend_fact_revision r join spend_fact f on f.id = r.fact_id where f.service_id = 'svc-b'",
    )).rows;
    assert.deepEqual(rev.map((x) => [x.old_net, x.new_net]), [[5, 0]]);
    // A second read without repo-b changes nothing more.
    const again = await upsertFacts(db, "ci", "metered", [fact("svc-b", "repo-a", "2026-12-05", 10)], 2, "2026-12-06", { window: win });
    assert.equal(again.removed, 0);
  });

  it("returns each contributor's first seen day", async () => {
    await upsertFacts(db, "ci", "metered", [fact("svc-c", "repo-c", "2026-11-02", 1), fact("svc-c", "repo-c", "2026-11-20", 1)], 2, "2026-12-06");
    const c = (await loadContributors(db)).find((x) => x.service === "svc-c");
    assert.equal(c?.firstSeen, "2026-11-02");
  });

  it("marks services removed from the config as undeclared", async () => {
    logs.length = 0;
    await syncRegistry(db, CONFIG, log);
    await syncRegistry(db, SMALL_CONFIG, log);
    const rows = (await db.query<{ id: string; declared: boolean }>("select id, declared from service where id in ('ci-runner', 'ci-storage') order by id")).rows;
    assert.deepEqual(rows.map((x) => [x.id, x.declared]), [["ci-runner", true], ["ci-storage", false]]);
    const s = logs.filter((l) => l.event === "registry_synced");
    assert.equal(s.length, 2);
    assert.equal(s[1].undeclared, 1);
    assert.equal(s[1].services, 1);
  });
});

describe("a source added after go-live", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("records its history's alerts quietly (Notion only): no Slack post on its first read or after", async () => {
    // highwater is already live (its go-live summary went out before this source existed).
    await db.query("insert into marker (name) values ('live#started')");
    const posted: string[] = [];
    const logs: Record<string, unknown>[] = [];
    const run = (now: Date) =>
      collectOnce({ config: CONFIG, db, env, now, fetchImpl: fakeGithub(isoDay(now), posted), log: (m) => logs.push(m), outputs: new SlackOutputs(new Map([["alerts", env.TEST_SLACK]]), fakeGithub(isoDay(now), posted), () => {}, async () => {}), notion: null, force: true });
    const first = await run(new Date("2026-12-12T21:00:00Z"));
    assert.deepEqual(first.sources.map((x) => x.state), ["ok"]);
    const open = (await db.query<{ check_name: string; sent_level: number }>("select check_name, sent_level from alert where state = 'open'")).rows;
    assert.ok(open.some((r) => r.check_name === "spike"), "the spike history is recorded");
    assert.ok(open.every((r) => r.sent_level === 0), "nothing was announced");
    assert.deepEqual(posted.filter((t) => /^\*(WARN|URGENT|CRITICAL)\*/.test(t)), [], posted.join("\n---\n"));
    assert.ok(logs.some((l) => l.event === "alert_transition" && /new source/.test(String(l.reason))), "the quiet decision is logged");
    // The next runs (the spike still flagging) stay quiet too.
    await run(new Date("2026-12-12T22:00:00Z"));
    await run(new Date("2026-12-13T21:00:00Z"));
    assert.deepEqual(posted.filter((t) => /^\*(WARN|URGENT|CRITICAL)\* Spike/.test(t)), [], posted.join("\n---\n"));
  });
});
