import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, migrate, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { ConnectorError, safeError } from "../src/errors.ts";
import { ApiError, defaultFetch } from "../src/http.ts";
import { NotionError, NotionHttp } from "../src/notion-http.ts";
import { alertProperties, rewritePage, toBlocks, upsertAlerts } from "../src/outputs/notion.ts";
import { localDays } from "../src/local-day.ts";
import { LogOutputs, makeOutputs, SlackOutputs } from "../src/outputs/sinks.ts";
import type { AlertRow } from "../src/spend/alerts.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { noSleep } from "./helpers.ts";

function fact(service: string, repo: string, date: string, net: number): FactInput {
  return { service, date, kind: "usage", basis: "usage", path: [{ kind: "repo", id: repo, name: repo }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null };
}

/**
* Delivery: Slack posts, Notion writes and the collect run's bookkeeping around them. Slack and Notion are
* local HTTP listeners reached over the real network (fetch); the store is a real Postgres (TEST_DATABASE_URL).
*/
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

type Json = Record<string, any>;
interface Seen {
  method: string;
  path: string;
  body: Json | null;
}
interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A real HTTP server on 127.0.0.1. `handle` answers each request; every request is recorded. */
async function listener(handle: (r: Seen) => Reply): Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const r: Seen = { method: req.method ?? "GET", path: req.url ?? "/", body: raw ? (JSON.parse(raw) as Json) : null };
      seen.push(r);
      const out = handle(r);
      res.writeHead(out.status, { "content-type": "application/json", ...(out.headers ?? {}) });
      res.end(JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((ok) => {
      server.closeAllConnections();
      server.close(() => ok());
    });
  open.add(close);
  return { base: `http://127.0.0.1:${port}`, seen, close };
}

/** Listeners a failed test left open; closed at the end so the run can exit. */
const open = new Set<() => Promise<void>>();
after(async () => {
  for (const close of open) await close();
});

/** Slack webhooks: POST /hook/<channel>. `status(channel)` picks the reply. */
async function slack(status: (ch: string) => number = () => 200) {
  const l = await listener((r) => ({ status: status(r.path.replace("/hook/", "")) }));
  const posts = (ch?: string) => l.seen.filter((r) => !ch || r.path === `/hook/${ch}`).map((r) => String(r.body?.text ?? ""));
  const hooks = (chs: string[]) => new Map(chs.map((c) => [c, `${l.base}/hook/${c}`]));
  return { ...l, posts, hooks };
}

/** A small Notion: an Alerts database, pages with a State, and a page body of blocks. */
interface FakePage {
  id: string;
  state: string | null;
  archived: boolean;
  alertKey: string | null;
}
async function notion() {
  const pages = new Map<string, FakePage>();
  const children: { id: string; type: string }[] = [];
  let n = 0;
  const o = {
    failAll: 0 as number,
    appendStatus: 200,
    pages,
    children,
  };
  const l = await listener((r) => {
    if (o.failAll) return { status: o.failAll, body: { message: "nope" } };
    const p = r.path.replace(/^\/v1/, "");
    let m: RegExpMatchArray | null;
    if (r.method === "POST" && /^\/databases\/[^/]+\/query$/.test(p)) {
      const key = r.body?.filter?.rich_text?.equals;
      const hit = [...pages.values()].find((x) => x.alertKey === key && !x.archived);
      return { status: 200, body: { results: hit ? [{ id: hit.id, properties: { State: { select: hit.state ? { name: hit.state } : null } } }] : [] } };
    }
    if (r.method === "POST" && p === "/pages") {
      const id = `page-${++n}`;
      pages.set(id, { id, state: r.body?.properties?.State?.select?.name ?? null, archived: false, alertKey: r.body?.properties?.["Alert ID"]?.rich_text?.[0]?.text?.content ?? null });
      return { status: 200, body: { id } };
    }
    if ((m = p.match(/^\/pages\/([^/]+)$/))) {
      const pg = pages.get(m[1]);
      if (!pg) return { status: 404, body: { code: "object_not_found" } };
      if (r.method === "GET") return { status: 200, body: { id: pg.id, archived: pg.archived, properties: { State: { select: pg.state ? { name: pg.state } : null } } } };
      if (pg.archived) return { status: 400, body: { code: "validation_error" } };
      const st = r.body?.properties?.State;
      if (st) pg.state = st.select?.name ?? null;
      return { status: 200, body: { id: pg.id } };
    }
    if ((m = p.match(/^\/blocks\/([^/?]+)\/children/))) {
      if (r.method === "GET") return { status: 200, body: { results: children, has_more: false, next_cursor: null } };
      if (o.appendStatus !== 200) return { status: o.appendStatus, body: { code: "validation_error" } };
      const added = (r.body?.children ?? []).map((b: Json) => ({ id: `blk-${++n}`, type: String(b.type) }));
      const at = r.body?.after ? children.findIndex((c) => c.id === r.body!.after) + 1 : children.length;
      children.splice(at, 0, ...added);
      return { status: 200, body: { results: added } };
    }
    if (r.method === "DELETE" && (m = p.match(/^\/blocks\/([^/]+)$/))) {
      const i = children.findIndex((c) => c.id === m![1]);
      if (i >= 0) children.splice(i, 1);
      return { status: 200, body: {} };
    }
    return { status: 404 };
  });
  /** NotionHttp's fetch, pointed at this listener instead of api.notion.com. */
  const fetchImpl: FetchLike = (url, init) => defaultFetch(url.replace("https://api.notion.com", l.base), init);
  return { ...l, o, fetchImpl };
}


const CONFIG_TEXT = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
alerts:
  default_route: alerts
  routes:
    - { match: { check: stale_source }, to: [alerts, ops] }
    - { match: { category: ci }, to: [cich] }
outputs:
  slack: { channels: { alerts: { webhook_env: HOOK_ALERTS }, ops: { webhook_env: HOOK_OPS }, cich: { webhook_env: HOOK_CI } } }
  notion: { alerts_database_id: alertsdb }
  digest: { time: "23:59" }
`;
const CONFIG = parseConfig(CONFIG_TEXT);
const NOW = new Date("2026-12-12T21:00:00Z"); // 1 PM PST
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000);

function alertRow(over: Partial<AlertRow>): AlertRow {
  return {
    id: null,
    alertKey: "spike|category:ci|2026-12-01",
    check: "spike",
    scopeKey: "category:ci",
    scopeLabel: "CI",
    level: 2,
    peakLevel: 2,
    sentLevel: 2,
    state: "open",
    openedOn: "2026-12-01",
    lastFlaggedOn: "2026-12-02",
    closedOn: null,
    closeReason: null,
    actionOn: null,
    actionBy: null,
    evidence: { text: "x" },
    owner: null,
    notionPageId: null,
    lastSentDay: "2026-12-02",
    ...over,
  };
}

describe("errors", () => {
  it("B16: a ConnectorError keeps its message; other errors give their name only", () => {
    assert.equal(safeError(new ConnectorError("github: no installation token returned")), "github: no installation token returned");
    assert.equal(safeError(new ApiError("github", "/x", 500)), "github /x failed (HTTP 500)");
    assert.equal(safeError(new TypeError("Bearer sk-live-123 rejected")), "TypeError");
    assert.equal(safeError("nope"), "unknown error");
  });
});

describe("Notion blocks", () => {
  it("B9: splits a long code fence into 2000-character rich_text items", () => {
    const code = "x".repeat(5000);
    const blocks = toBlocks(`# T\n\`\`\`\n${code}\n\`\`\``) as Json[];
    const rt = blocks[1].code.rich_text as Json[];
    assert.equal(rt.length, 3);
    assert.equal(rt.map((x) => x.text.content).join(""), code);
    assert.ok(rt.every((x) => x.text.content.length <= 2000));
  });
});

describe("Notion over HTTP", () => {
  it("B8: gives the real status after retries, sleeps only between tries, backs off on network errors", async () => {
    const n = await notion();
    n.o.failAll = 503;
    const sleeps: number[] = [];
    const logs: Json[] = [];
    const api = new NotionHttp("secret-token", n.fetchImpl, async (ms) => void sleeps.push(ms), (m) => logs.push(m));
    await assert.rejects(api.call("query", "POST", "/databases/x/query", {}), (e: unknown) => e instanceof NotionError && e.status === 503 && !e.message.includes("secret"));
    assert.equal(n.seen.length, 3);
    assert.equal(sleeps.filter((ms) => ms >= 1000).length, 2, `backoff sleeps: ${sleeps}`);
    assert.ok(logs.some((l) => l.event === "http_retry" && l.source === "notion" && l.status === 503));
    assert.ok(!JSON.stringify(logs).includes("secret-token"));
    await n.close();

    // Network errors back off too.
    const netSleeps: number[] = [];
    const dead = new NotionHttp("t", async () => {
      throw new TypeError("fetch failed");
    }, async (ms) => void netSleeps.push(ms));
    await assert.rejects(dead.call("read", "GET", "/pages/x"), (e: unknown) => e instanceof NotionError && e.status === null);
    assert.equal(netSleeps.filter((ms) => ms >= 1000).length, 2);
  });

it("B7b: Notion alert dates are local dates (a UTC bucket that started at 4 PM Pacific is today, not tomorrow)", () => {
  const shown = localDays("America/Los_Angeles", "2026-12-12");
  const props = alertProperties(alertRow({ openedOn: "2026-12-11", lastFlaggedOn: "2026-12-13" }), "s", true, shown) as Record<string, { date?: { start: string } }>;
  assert.equal(props.Opened.date?.start, "2026-12-11");
  assert.equal(props["Last flagged"].date?.start, "2026-12-12");
  assert.doesNotMatch(JSON.stringify(props), /UTC/);
});

  it("B7: a stored page id that is gone falls back to the query and create", async () => {
    const n = await notion();
    const api = new NotionHttp("t", n.fetchImpl, noSleep);
    const res = await upsertAlerts(api, "alertsdb", [{ alert: alertRow({ notionPageId: "deleted-page" }), summary: "s" }], () => true, (d) => d);
    const pid = res.pageIds.get("spike|category:ci|2026-12-01");
    assert.ok(pid && pid !== "deleted-page", `new page id, got ${pid}`);
    assert.ok(n.o.pages.has(pid!));
    // An archived page is treated the same way.
    n.o.pages.get(pid!)!.archived = true;
    const again = await upsertAlerts(api, "alertsdb", [{ alert: alertRow({ notionPageId: pid! }), summary: "s" }], () => true, (d) => d);
    assert.notEqual(again.pageIds.get("spike|category:ci|2026-12-01"), pid);
    await n.close();
  });

  it("B11: a failed append leaves the old page body in place", async () => {
    const n = await notion();
    n.o.children.push({ id: "old-1", type: "paragraph" }, { id: "db-1", type: "child_database" });
    n.o.appendStatus = 400;
    const api = new NotionHttp("t", n.fetchImpl, noSleep);
    await assert.rejects(rewritePage(api, "page", "# New\nhello"));
    assert.deepEqual(n.o.children.map((c) => c.id), ["old-1", "db-1"]);
    // When the append works, the old body goes and the new one sits where it was, before the database.
    n.o.appendStatus = 200;
    const logs: Json[] = [];
    await rewritePage(api, "page", "# New\nhello", (m) => logs.push(m));
    assert.deepEqual(n.o.children.map((c) => c.type), ["heading_2", "paragraph", "child_database"]);
    assert.ok(logs.some((l) => l.event === "notion_page_rewritten" && l.blocks === 2 && l.deleted === 1));
    await n.close();
  });
});

describe("Slack outputs", () => {
  it("B6: a live run with a configured channel that has no webhook is refused, and the mode is logged", () => {
    const logs: Json[] = [];
    assert.throws(() => makeOutputs(CONFIG, true, { HOOK_ALERTS: "http://127.0.0.1:1/x" }, defaultFetch, (m) => logs.push(m)), /HOOK_OPS|ops/);
    assert.ok(logs.some((l) => l.event === "outputs_mode" && l.live === true && Array.isArray(l.missing) && l.missing.includes("ops")));
    const dry: Json[] = [];
    assert.ok(makeOutputs(CONFIG, false, {}, defaultFetch, (m) => dry.push(m)) instanceof LogOutputs);
    assert.ok(dry.some((l) => l.event === "outputs_mode" && l.live === false));
  });

  it("B4/B24: reports each channel, logs each post, and retries only within a channel", async () => {
    let tries = 0;
    const s = await slack((ch) => (ch === "ops" && ++tries < 3 ? 500 : 200));
    const logs: Json[] = [];
    const out = new SlackOutputs(s.hooks(["alerts", "ops"]), defaultFetch, (m) => logs.push(m), noSleep);
    const r = await out.post(["alerts", "ops"], "hi");
    assert.deepEqual(r, { delivered: ["alerts", "ops"], failed: [] });
    assert.equal(s.posts("alerts").length, 1);
    assert.equal(s.posts("ops").length, 3);
    // One slack_post per channel with the outcome; each retry is an http_retry that names the channel, never the URL.
    const ops = logs.filter((l) => l.event === "slack_post" && l.channel === "ops");
    assert.deepEqual(ops.map((l) => [l.ok, l.status]), [[true, 200]]);
    const retries = logs.filter((l) => l.event === "http_retry" && l.source === "slack");
    assert.deepEqual(retries.map((l) => [l.path, l.status, l.attempt]), [["channel ops", 500, 1], ["channel ops", 500, 2]]);
    assert.ok(!JSON.stringify(logs).includes(s.base), "webhook URLs are never logged");
    await s.close();
  });
});

describe("collect delivery on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let config: SpendConfig = CONFIG;
  before(async () => {
    const name = decodeURIComponent(new URL(URL_!).pathname.replace(/^\//, ""));
    if (!/_test$/.test(name)) throw new Error(`refusing to drop schema public in database "${name}"`);
    db = connect(URL_!);
  });
  after(async () => db?.end());
  beforeEach(async () => {
    config = CONFIG;
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await syncRegistry(db, CONFIG);
  });

  /** A good read of `ci` long ago and nothing since: the stale_source check fires CRITICAL. */
  const seedStale = (newestDay: string | null = null) =>
    db.query("insert into collector_run (connector, started_at, finished_at, ok, newest_day) values ('ci', $1, $1, true, $2)", [hours(-72), newestDay]);
  const seedAlert = async (a: AlertRow) => {
    const r = await db.query<{ id: number }>(
      `insert into alert (alert_key, check_name, scope_key, scope_label, level, peak_level, sent_level, state, opened_on, last_flagged_on, action_on, action_by, evidence, notion_page_id, last_sent_day)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning id`,
      [a.alertKey, a.check, a.scopeKey, a.scopeLabel, a.level, a.peakLevel, a.sentLevel, a.state, a.openedOn, a.lastFlaggedOn, a.actionOn, a.actionBy, JSON.stringify(a.evidence), a.notionPageId, a.lastSentDay],
    );
    return r.rows[0].id;
  };
  const alertState = async (key: string) => (await db.query<{ state: string; sent_level: number }>("select state, sent_level from alert where alert_key = $1", [key])).rows[0];
  const run = (now: Date, outputs: SlackOutputs | LogOutputs, extra: { notion?: NotionHttp | null; log?: (m: Json) => void; only?: string[]; fetchImpl?: FetchLike; env?: Record<string, string>; backfillFrom?: string } = {}) =>
    collectOnce({
      config,
      db,
      env: extra.env ?? {},
      now,
      fetchImpl: extra.fetchImpl ?? (async () => ({ ok: false, status: 500, json: async () => ({}) })),
      log: extra.log ?? (() => {}),
      outputs,
      notion: extra.notion ?? null,
      only: extra.only ?? ["none"],
      force: true,
      backfillFrom: extra.backfillFrom,
    });

  it("B4: after a partial failure, the retry posts only to the channel that failed", async () => {
    await seedStale();
    let ops = 500;
    const s = await slack((ch) => (ch === "ops" ? ops : 200));
    const out = () => new SlackOutputs(s.hooks(["alerts", "ops"]), defaultFetch, () => {}, noSleep);
    const r1 = await run(NOW, out());
    assert.equal(r1.alerts.failedPosts, 1);
    assert.equal(r1.good, false);
    ops = 200;
    await run(hours(1), out());
    assert.equal(s.posts("alerts").filter((t) => /stale|no good read/i.test(t)).length, 1, `alerts got: ${s.posts("alerts").join(" | ")}`);
    assert.equal(s.posts("ops").filter((t) => /stale|no good read/i.test(t)).length, 4); // 3 tries, then the retry
    assert.equal((await alertState("stale_source|source:ci|2026-12-12")).sent_level, 3);
    await s.close();
  });

  it("CLOSED goes to the digest only: never posted, the alert closes at once (alert review, Dec 16, 2026)", async () => {
    await seedAlert(alertRow({}));
    const s = await slack();
    const logs: Json[] = [];
    await run(NOW, new SlackOutputs(s.hooks(["alerts", "cich"]), defaultFetch, () => {}, noSleep), { log: (m) => logs.push(m) });
    assert.equal((await alertState("spike|category:ci|2026-12-01")).state, "closed", "stored closed now: no post to wait for");
    assert.equal(s.posts().filter((t) => /^\*CLOSED\*/.test(t)).length, 0, s.posts().join(" | "));
    assert.ok(logs.some((l) => l.event === "alert_not_posted" && l.notice === "closed" && l.reason === "digest only"));
    await run(hours(1), new SlackOutputs(s.hooks(["alerts", "cich"]), defaultFetch, () => {}, noSleep));
    assert.equal(s.posts().filter((t) => /^\*CLOSED\*/.test(t)).length, 0);
    await s.close();
  });
  
  it("still critical is dropped: a CRITICAL alert posted yesterday is not reposted today", async () => {
    await seedStale();
    await db.query("insert into marker (name) values ('live#started')");
    await seedAlert(alertRow({ alertKey: "stale_source|source:ci|2026-12-12", check: "stale_source", scopeKey: "source:ci", scopeLabel: "ci", level: 3, peakLevel: 3, sentLevel: 3, openedOn: "2026-12-12", lastFlaggedOn: "2026-12-12", lastSentDay: "2026-12-11" }));
    const s = await slack();
    const logs: Json[] = [];
    const r = await run(NOW, new SlackOutputs(s.hooks(["alerts", "ops"]), defaultFetch, () => {}, noSleep), { log: (m) => logs.push(m) });
    assert.deepEqual(s.posts(), [], "nothing reposted");
    assert.equal(r.alerts.notices, 0);
    // planAlerts plans no "still critical" notice any more (one alert per problem); the catalog drops one if it did.
    assert.ok(!logs.some((l) => l.notice === "still critical"), JSON.stringify(logs.filter((l) => l.notice != null)));
    assert.equal((await alertState("stale_source|source:ci|2026-12-12")).state, "open", "the alert itself stays open");
    await s.close();
  });
  
  it("week over week goes to the digest only: it opens, and is not posted", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    // Two weeks at $100 a day, then a week at $200: week over week (1.5x, over $500), under the spike factor.
    const days = Array.from({ length: 21 }, (_, i) => addDays("2026-11-21", i));
    await upsertFacts(db, "ci", "metered", days.map((d, i) => fact("ci-runner", "repo-a", d, i >= 14 ? 200 : 100)), 2, "2026-12-12");
    const s = await slack();
    const logs: Json[] = [];
    await run(NOW, new SlackOutputs(s.hooks(["alerts", "ops", "cich"]), defaultFetch, () => {}, noSleep), { log: (m) => logs.push(m) });
    const wow = (await db.query<{ state: string; sent_level: number }>("select state, sent_level from alert where check_name = 'week_over_week'")).rows;
    assert.ok(wow.length > 0 && wow.every((w) => w.state === "open" && w.sent_level === 0), JSON.stringify(wow));
    assert.equal(s.posts().filter((t) => /week over week/i.test(t)).length, 0, s.posts().join(" | "));
    assert.ok(logs.some((l) => l.event === "alert_not_posted" && String(l.alert).startsWith("week_over_week|") && l.reason === "digest only"));
    await s.close();
  });
  
  it("B5: a live alert with no channel is not marked sent", async () => {
    config = parseConfig(CONFIG_TEXT.replace("  default_route: alerts\n", "").replace("    - { match: { check: stale_source }, to: [alerts, ops] }\n", ""));
    await seedStale();
    const logs: Json[] = [];
    const r = await run(NOW, new SlackOutputs(new Map(), defaultFetch, (m) => logs.push(m), noSleep), { log: (m) => logs.push(m) });
    assert.equal((await alertState("stale_source|source:ci|2026-12-12")).sent_level, 0);
    assert.equal(r.alerts.unrouted, 1, JSON.stringify(logs.filter((l) => /alert/.test(String(l.event)))));
    assert.ok(logs.some((l) => l.event === "alert_not_sent" && l.reason === "no channel"));
  });

  it("B1/B10/B24: Notion State follows the alert without a reopen loop; a CLI acknowledge reaches Notion", async () => {
    const n = await notion();
    n.o.pages.set("p-closed", { id: "p-closed", state: "Acknowledged", archived: false, alertKey: "spike|category:ci|2026-12-01" });
    await seedAlert(alertRow({ notionPageId: "p-closed" }));
    await seedStale();
    n.o.pages.set("p-stale", { id: "p-stale", state: "Open", archived: false, alertKey: "stale_source|source:ci|2026-12-12" });
    await seedAlert(alertRow({ alertKey: "stale_source|source:ci|2026-12-12", check: "stale_source", scopeKey: "source:ci", scopeLabel: "GitHub (ci)", level: 3, peakLevel: 3, sentLevel: 3, state: "acknowledged", openedOn: "2026-12-12", lastFlaggedOn: "2026-12-12", actionOn: "2026-12-12", actionBy: "cli", notionPageId: "p-stale", lastSentDay: "2026-12-12" }));
    const s = await slack();
    const logs: Json[] = [];
    const api = new NotionHttp("t", n.fetchImpl, noSleep);
    const out = () => new SlackOutputs(s.hooks(["alerts", "ops", "cich"]), defaultFetch, () => {}, noSleep);
    await run(NOW, out(), { notion: api, log: (m) => logs.push(m) });
    await run(hours(1), out(), { notion: api });
    await run(hours(2), out(), { notion: api });
    // CLOSED goes to the digest only: count notices that start with it.
    assert.equal(s.posts().filter((t) => /^\*CLOSED\*/.test(t)).length, 0, `posts: ${s.posts().join(" | ")}`);
    assert.equal((await alertState("spike|category:ci|2026-12-01")).state, "closed");
    assert.equal(n.o.pages.get("p-closed")!.state, "Closed");
    assert.equal(n.o.pages.get("p-stale")!.state, "Acknowledged");
    assert.equal((await alertState("stale_source|source:ci|2026-12-12")).state, "acknowledged");
    assert.ok(logs.some((l) => l.event === "notion_alerts_upserted" && typeof l.rows === "number"));
    assert.ok(logs.some((l) => l.event === "alert_transition" && l.key === "spike|category:ci|2026-12-01" && l.from === "open" && l.to === "closed"));
    await n.close();
    await s.close();
  });

  it("B12: the Notion WARN fires once at the threshold, and again on the next run if its post failed", async () => {
    const n = await notion();
    n.o.failAll = 401;
    await seedStale();
    let warnStatus = 200;
    const s = await slack(() => warnStatus);
    const api = new NotionHttp("t", n.fetchImpl, noSleep);
    const out = () => new SlackOutputs(s.hooks(["alerts", "ops", "cich"]), defaultFetch, () => {}, noSleep);
    const warns = () => s.seen.filter((r) => /Notion writes failed/.test(String(r.body?.text)) && r.path === "/hook/alerts").length;
    const results = [];
    for (let i = 0; i < 5; i++) {
      warnStatus = i === 2 ? 500 : 200;
      results.push(await run(hours(i), out(), { notion: api }));
    }
    // Run 3 tried (3 attempts, all 500), run 4 delivered it, run 5 stayed quiet.
    assert.equal(warns(), 4);
    assert.equal(results[2].good, false, "a lost WARN is not a good run (no heartbeat)");
    assert.equal(results[3].good, true);
    await n.close();
    await s.close();
  });

  /** The raw store has read `ci` for these days (a raw_fetch row, as a completed read writes). */
  const seedCoverage = (from: string, to: string) =>
    db.query("insert into raw_fetch (connector, from_day, to_day, kinds, records, mode) values ('ci', $1, $2, '{github.usage}', 0, 'initial')", [from, to]);
  const months = (urls: string[]) => urls.map((u) => new URL(u).searchParams.get("month")).sort();

  it("B25: --backfill-from reads only the days the raw store lacks; stored days are never read twice", async () => {
    const urls: string[] = [];
    const gh: FetchLike = async (url) => (urls.push(url), { ok: true, status: 200, json: async () => ({ usageItems: [] }) });
    const logs: Json[] = [];
    await seedCoverage("2026-11-15", "2026-12-09");
    await run(NOW, new LogOutputs(() => {}), { only: ["ci"], fetchImpl: gh, env: { TEST_GH_TOKEN: "placeholder" }, log: (m) => logs.push(m), backfillFrom: "2026-11-01" });
    const plan = logs.find((l) => l.event === "fetch_planned");
    assert.equal(plan?.mode, "backfill");
    // The gap (Nov 1-14) and the recent days (the 2-day lookback); not Nov 15 - Dec 6, which is stored.
    assert.deepEqual(plan?.ranges, [{ from: "2026-11-01", to: "2026-11-14" }, { from: "2026-12-07", to: "2026-12-12" }]);
    assert.deepEqual(months(urls), ["11", "12"]);
    // The same backfill again: nothing is missing now, so only the recent days (the new high-water mark, less 2) are read.
    urls.length = 0;
    logs.length = 0;
    await run(NOW, new LogOutputs(() => {}), { only: ["ci"], fetchImpl: gh, env: { TEST_GH_TOKEN: "placeholder" }, log: (m) => logs.push(m), backfillFrom: "2026-11-01" });
    assert.deepEqual(logs.find((l) => l.event === "fetch_planned")?.ranges, [{ from: "2026-12-10", to: "2026-12-12" }]);
    assert.deepEqual(months(urls), ["12"]);
  });

  it("a source read minutes ago but with nothing in the raw store is read now (the first raw-store read never waits for the schedule)", async () => {
    const gh: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({ usageItems: [] }) });
    const logs: Json[] = [];
    await db.query("insert into collector_run (connector, started_at, finished_at, ok) values ('ci', $1, $1, true)", [hours(-0.1)]);
    const s = await run(NOW, new LogOutputs(() => {}), { only: ["ci"], fetchImpl: gh, env: { TEST_GH_TOKEN: "placeholder" }, log: (m) => logs.push(m) });
    assert.deepEqual(s.sources.map((x) => x.state), ["ok"]);
    assert.equal(logs.find((l) => l.event === "fetch_planned")?.mode, "initial");
  });

  it("B14/B15/B24: reads from the high-water mark less the lookback; after an outage, from the last day read; nothing stored: the first read", async () => {
    const gh: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({ usageItems: [] }) });
    const env = { TEST_GH_TOKEN: "placeholder" };
    const logs: Json[] = [];
    // Runs but nothing in the raw store (a database from before the raw store): the first read.
    await db.query("insert into collector_run (connector, started_at, finished_at, ok) values ('ci', $1, $1, true)", [hours(-5)]);
    await run(NOW, new LogOutputs(() => {}), { only: ["ci"], fetchImpl: gh, env, log: (m) => logs.push(m) });
    assert.equal(logs.find((l) => l.event === "fetch_planned")?.mode, "initial");
    assert.equal(logs.find((l) => l.event === "source_read")?.backfill, true);

    await db.query("delete from raw_fetch");
    await seedCoverage("2026-10-01", "2026-12-09");
    logs.length = 0;
    await run(NOW, new LogOutputs(() => {}), { only: ["ci"], fetchImpl: gh, env, log: (m) => logs.push(m) });
    const first = logs.find((l) => l.event === "source_read");
    assert.equal(first?.backfill, false);
    // GitHub reads whole months: the covered days start on the 1st; the read asked for Dec 7-9.
    assert.deepEqual(logs.find((l) => l.event === "fetch_planned")?.ranges, [{ from: "2026-12-07", to: "2026-12-12" }]);
    assert.equal(typeof first?.duration_ms, "number");

    await db.query("delete from raw_fetch");
    await seedCoverage("2026-10-01", "2026-12-02");
    logs.length = 0;
    await run(NOW, new LogOutputs(() => {}), { only: ["ci"], fetchImpl: gh, env, log: (m) => logs.push(m) });
    const gap = logs.find((l) => l.event === "fetch_planned") as { ranges: { from: string }[] } | undefined;
    assert.ok(String(gap?.ranges[0].from) <= "2026-12-02", `from ${gap?.ranges[0].from}`);
  });
});
