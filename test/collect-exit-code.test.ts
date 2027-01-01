import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The exit code and the heartbeat of a live `collect`, through the command itself: only the network is replaced.
 * Runs when TEST_DATABASE_URL is set.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const NOW = new Date("2026-12-12T21:00:00Z");
const HOUR = 3_600_000;
const HOOK = "https://slack.example.com/hook";
const HEARTBEAT = "https://heartbeat.example.com/ping";
const ROUTED = `
alerts: { live: true, default_route: alerts }`;
const UNROUTED = `
alerts: { live: true }`;
const CONFIG = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
storage: { database_url_env: TEST_EXIT_DB }
collect: { backfill_from: 2026-12-09 }
connectors:
  depot: { type: depot, auth: { token_env: TEST_DEPOT }, price_per_minute: { default: 1 } }
  gh: { type: github, orgs: [example-org], auth: { token_env: TEST_GH }, products: { actions: ci-runner } }
services:
  depot: { name: Depot, category: ci, primary_connector: depot }
  ci-runner: { name: CI runner, category: ci, primary_connector: gh }
outputs:
  slack: { channels: { alerts: { webhook_env: TEST_HOOK } } }
  heartbeat: { url_env: TEST_HEARTBEAT }`;

describe("collect exit code", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let dir: string;
  const realFetch = globalThis.fetch;
  /** What the network does in a test: the vendors that fail, and Slack's answer. */
  let down: string[];
  let slackStatus: number;
  let posts: string[];
  let pings: number;

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    dir = await mkdtemp(join(tmpdir(), "highwater-exit-"));
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === HEARTBEAT) {
        pings++;
        return new Response("ok");
      }
      if (url === HOOK) {
        posts.push(String(init?.body));
        return new Response("{}", { status: slackStatus });
      }
      return new Response("{}", { status: down.includes(url.includes("depot.dev") ? "depot" : "gh") ? 400 : 200 });
    };
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await db.query("insert into marker (name) values ('live#started')");
    down = ["gh"];
    slackStatus = 200;
    posts = [];
    pings = 0;
  });
  after(async () => {
    globalThis.fetch = realFetch;
    await db?.end();
    await rm(dir, { recursive: true, force: true });
  });

  const goodRead = (connector: string, hoursAgo: number) =>
    db.query("insert into collector_run (connector, started_at, finished_at, ok) values ($1, $2, $2, true)", [connector, new Date(NOW.getTime() - hoursAgo * HOUR)]);
  const collect = async (o: { alerts?: string; env?: Record<string, string>; now?: Date } = {}) => {
    const path = join(dir, "highwater.yaml");
    await writeFile(path, CONFIG + (o.alerts ?? ROUTED));
    const env = { HIGHWATER_CONFIG: path, TEST_EXIT_DB: URL_!, TEST_DEPOT: "placeholder", TEST_GH: "placeholder", TEST_HOOK: HOOK, TEST_HEARTBEAT: HEARTBEAT, ...o.env };
    return main(["collect", "--force"], env, o.now ?? NOW);
  };
  const stalePosts = () => posts.filter((p) => /no good read from gh/.test(p)).length;

  it("0 when a stale vendor failure is the only fault, in the run that posts the alert and in the next; no heartbeat", async () => {
    await goodRead("gh", 13);
    assert.equal(await collect(), 0);
    assert.equal(stalePosts(), 1);
    assert.equal(await collect({ now: new Date(NOW.getTime() + HOUR) }), 0);
    assert.equal(pings, 0);
  });

  it("0 and a heartbeat when every source reads", async () => {
    down = [];
    assert.equal(await collect(), 0);
    assert.equal(pings, 1);
  });

  it("1 when the stale alert could not be posted", async () => {
    await goodRead("gh", 13);
    slackStatus = 400;
    assert.equal(await collect(), 1);
    assert.equal(stalePosts(), 1);
  });

  it("1 when the stale alert has no channel", async () => {
    await goodRead("gh", 13);
    assert.equal(await collect({ alerts: UNROUTED }), 1);
    assert.deepEqual(posts, []);
  });

  it("1 when the failed source never had a good read", async () => {
    assert.equal(await collect(), 1);
    assert.equal(stalePosts(), 1);
  });

  it("1 when another source fails on highwater's side", async () => {
    await goodRead("gh", 13);
    await goodRead("depot", 1);
    assert.equal(await collect({ env: { TEST_DEPOT: "" } }), 1);
  });

  it("1 when a stale source fails on highwater's side", async () => {
    await goodRead("gh", 13);
    assert.equal(await collect({ env: { TEST_GH: "" } }), 1);
  });
});
