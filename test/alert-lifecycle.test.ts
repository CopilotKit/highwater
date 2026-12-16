import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { FactInput, PaymentEventInput } from "../src/connectors/types.ts";
import { CARD_CHECK_SQL, connect, finishRun, loadPaymentEventsByScope, migrate, startRun, syncRegistry, upsertCards, upsertFacts, upsertPaymentEvents, type Db } from "../src/db.ts";
import type { NotionApi } from "../src/notion-http.ts";
import { LogOutputs, SlackOutputs } from "../src/outputs/sinks.ts";
import { loadAlerts, markSent, recordAction, saveAlert, setNotionPageId } from "../src/spend/alert-store.ts";
import { PAYMENT_AGED_OUT, PAYMENT_CHECKS_OFF, PAYMENT_EVENT_MISSING, PAYMENT_MERGED, SCOPE_UNREGISTERED, TREND_SKIPS_BILLED, ZERO_DECLINE_NOT_FAILED, type AlertRow } from "../src/spend/alerts.ts";
import { isZeroDecline } from "../src/spend/evaluate.ts";
import { collectOnce } from "../src/spend/run.ts";
import { PAYMENT_EVENT_LIMIT, readPaymentEvents } from "../src/dashboard/queries.ts";
import { addDays } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The alert life cycle across runs, on a real Postgres: what gets posted, what is stored, and what a
 * person's decision does. Runs when TEST_DATABASE_URL is set (a database whose name ends in _test).
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/** A made-up Notion database id, dashed as Notion shows it (built, so the leak check sees no id shape). */
const ALERTS_DB = ["ab".repeat(4), "cd".repeat(2), "ef".repeat(2), "01".repeat(2), "23".repeat(6)].join("-");
const ALERTS_LINK = `<https://www.notion.so/${ALERTS_DB.replace(/-/g, "")}|Notion Alerts>`;

const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci, check_kinds: [repo] }
alerts: { default_route: alerts }
outputs:
  slack: { channels: { alerts: { webhook_env: TEST_SLACK } } }
  digest: { time: "23:59" }
  notion: { alerts_database_id: "${ALERTS_DB}" }
`);

const HOOK = "https://hooks.example.invalid/x";
const env = { TEST_GH_TOKEN: "placeholder-token", TEST_SLACK: HOOK };

function slack(posted: string[]): SlackOutputs {
  const fetchImpl: FetchLike = async (_url, init) => {
    posted.push(JSON.parse(init!.body!).text);
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return new SlackOutputs(new Map([["alerts", HOOK]]), fetchImpl, () => {}, async () => {});
}

const noFetch: FetchLike = async () => ({ ok: false, status: 404, json: async () => ({}) });

/** A Notion Alerts database in memory. `person(key, state)` is a person changing State in the UI. */
function fakeNotion() {
  const pages = new Map<string, { key: string; state: string | null }>();
  let n = 0;
  const view = (id: string) => ({ id, properties: { State: { select: pages.get(id)!.state ? { name: pages.get(id)!.state } : null } } });
  const stateOf = (props: Record<string, { select?: { name: string } }>) => props.State?.select?.name ?? null;
  const keyOf = (props: Record<string, { rich_text?: { text: { content: string } }[] }>) => props["Alert ID"]?.rich_text?.[0]?.text.content ?? "";
  const api: NotionApi = {
    async call(_op, method, path, body) {
      const b = body as { filter?: { rich_text: { equals: string } }; properties?: Record<string, never> } | undefined;
      if (method === "POST" && path.endsWith("/query")) {
        const hit = [...pages.entries()].find(([, p]) => p.key === b!.filter!.rich_text.equals);
        return { results: hit ? [view(hit[0])] : [] };
      }
      if (method === "POST" && path === "/pages") {
        const id = `page-${++n}`;
        pages.set(id, { key: keyOf(b!.properties!), state: stateOf(b!.properties!) });
        return { id };
      }
      const id = path.split("/").at(-1)!;
      if (method === "GET") return view(id);
      const s = stateOf(b!.properties!);
      if (s) pages.get(id)!.state = s;
      return { id };
    },
  };
  return {
    api,
    person(keyPrefix: string, state: string) {
      for (const p of pages.values()) if (p.key.startsWith(keyPrefix)) p.state = state;
    },
    /** The State of each page whose Alert ID starts with `keyPrefix`: one entry per page, so a duplicate page shows. */
    states(keyPrefix: string): (string | null)[] {
      return [...pages.values()].filter((p) => p.key.startsWith(keyPrefix)).map((p) => p.state);
    },
  };
}

function fact(repo: string, date: string, list: number): FactInput {
  return { service: "ci-runner", date, kind: "usage", basis: "usage", path: [{ kind: "repo", id: repo, name: repo }], list, discount: 0, net: list, currency: "USD", quantity: null, unit: null };
}

function daily(repo: string, from: string, to: string, amount: (d: string) => number): FactInput[] {
  const out: FactInput[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(fact(repo, d, amount(d)));
  return out;
}

describe("alert life cycle on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await syncRegistry(db, CONFIG);
  });
  after(async () => db?.end());

  const run = (now: Date, outputs: SlackOutputs | LogOutputs, notion: NotionApi | null = null) =>
    collectOnce({ config: CONFIG, db, env, now, fetchImpl: noFetch, log: () => {}, outputs, notion, only: ["none"] });

  it("A1: a contributor with a long history is not a new spender, and nothing posts CLOSED day after day", async () => {
    await upsertFacts(db, "ci", "metered", daily("web", "2026-04-01", "2026-12-13", () => 80), 2, "2026-12-13");
    const posted: string[] = [];
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    await run(new Date("2026-12-13T21:00:00Z"), slack(posted));
    const rows = (await db.query<{ alert_key: string }>("select alert_key from alert where check_name = 'new_spender'")).rows;
    assert.deepEqual(rows.map((r) => r.alert_key), []);
    assert.deepEqual(posted.filter((t) => /CLOSED|New spender/.test(t)), []);
  });

  it("A21: dry runs never mark alerts sent, and the first live run neither says 'raised' nor posts their alerts one by one", async () => {
    await upsertFacts(db, "ci", "metered", daily("web", "2026-10-01", "2026-12-12", (d) => (d >= "2026-12-11" ? 1000 : 100)), 2, "2026-12-12");
    const dry = new LogOutputs(() => {});
    await run(new Date("2026-12-12T20:00:00Z"), dry);
    await run(new Date("2026-12-12T21:00:00Z"), dry);
    assert.ok(dry.messages.some((m) => /Spike: CI runner: /.test(m.text)), "the dry run reports the spike");
    assert.deepEqual(dry.messages.filter((m) => /level rose/.test(m.text)).map((m) => m.text), []);
    assert.equal((await db.query("select 1 from alert where sent_level > 0 or last_sent_day is not null")).rows.length, 0);

    const posted: string[] = [];
    await run(new Date("2026-12-12T22:00:00Z"), slack(posted));
    assert.deepEqual(posted.filter((t) => /level rose/.test(t)), []);
    assert.equal(posted.filter((t) => /Spike: CI runner: /.test(t)).length, 0, posted.join("\n---\n"));
    assert.equal(posted.filter((t) => /^\*highwater is live\*/.test(t) && /- CRITICAL Spike: CI runner \(since /.test(t)).length, 1, posted.join("\n---\n"));
    await run(new Date("2026-12-12T23:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /Spike: CI runner: /.test(t)).length, 0);
  });

  it("go-live: alerts dry runs recorded are summed up in one message, not posted one by one; alerts after go-live post", async () => {
    await upsertFacts(db, "ci", "metered", daily("web", "2026-10-01", "2026-12-13", (d) => (d >= "2026-12-11" ? 1000 : 100)), 2, "2026-12-13");
    await upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" }]);
    // A source has read (the digest needs one).
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-13", null);
    const dry = new LogOutputs(() => {});
    await run(new Date("2026-12-12T20:00:00Z"), dry);
    assert.ok(dry.messages.some((m) => /Spike: CI runner: /.test(m.text)) && dry.messages.some((m) => /Card near limit/.test(m.text)));

    // The first live run, after the 23:59 digest time: one go-live summary, and no digest or per-alert notice.
    const posted: string[] = [];
    await run(new Date("2026-12-13T07:59:30Z"), slack(posted));
    // The source went stale after the dry run: that alert is new at go-live, so it posts.
    assert.deepEqual(posted.slice(1).map((t) => t.split(":")[0]), ["*WARN* Stale source"], posted.join("\n---\n"));
    assert.match(posted[0], /^\*highwater is live\*/);
    // The Slack post links the Notion Alerts database (Slack mrkdwn link).
    assert.ok(posted[0].includes(`They are in the ${ALERTS_LINK} database.`), posted[0]);
    const openNow = (await db.query("select 1 from alert where state = 'open' and sent_level = 0")).rows.length;
    assert.match(posted[0], new RegExp(`${openNow} alerts were already open`));
    assert.equal((await db.query("select 1 from alert where sent_level > 0 and check_name <> 'stale_source'")).rows.length, 0);

    // Later runs stay quiet about them; a new alert after go-live posts; the next day's digest posts.
    await upsertCards(db, "brex", [
      { externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" },
      { externalId: "c2", name: "Infra", limit: 1000, available: 30, period: null, currency: "USD" },
    ]);
    await run(new Date("2026-12-13T21:00:00Z"), slack(posted));
    await run(new Date("2026-12-14T07:59:30Z"), slack(posted));
    assert.deepEqual(posted.filter((t) => /^\*(WARN|URGENT|CRITICAL)\* (Spike|Month running over|Week over week)/.test(t) || /\$40 left/.test(t)), [], posted.join("\n---\n"));
    // Slack names neither card (admin only): Infra is the one with $30 left.
    assert.equal(posted.filter((t) => /^\*URGENT\* Card near limit: a brex card\. .*\(\$30 left\)/.test(t)).length, 1, posted.join("\n---\n"));
    assert.equal(posted.filter((t) => /^\*highwater is live\*/.test(t)).length, 1);
    assert.equal(posted.filter((t) => /^\*Spend digest\*/.test(t)).length, 1);
  });

  it("go-live: a dry run before go-live logs what the first live run would post, and consumes nothing", async () => {
    await upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" }]);
    await run(new Date("2026-12-12T20:00:00Z"), new LogOutputs(() => {}));
    const preview = new LogOutputs(() => {});
    await run(new Date("2026-12-12T21:00:00Z"), preview);
    assert.deepEqual(preview.messages.map((m) => m.text.split("\n")[1]), [`1 alert was already open at go-live (1 urgent). They are not posted one by one. They are in the ${ALERTS_LINK} database.`]);
    assert.equal((await db.query("select 1 from marker where name like 'golive#%' or name = 'live#started'")).rows.length, 0);
  });

  it("go-live: a failed summary post is retried next run, and nothing is posted one by one meanwhile", async () => {
    await upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" }]);
    await run(new Date("2026-12-12T20:00:00Z"), new LogOutputs(() => {}));
    const down = new SlackOutputs(new Map([["alerts", HOOK]]), async () => ({ ok: false, status: 500, json: async () => ({}) }), () => {}, async () => {});
    const first = await run(new Date("2026-12-12T21:00:00Z"), down);
    assert.equal(first.good, false);
    const posted: string[] = [];
    await run(new Date("2026-12-12T22:00:00Z"), slack(posted));
    assert.equal(posted.length, 1, posted.join("\n---\n"));
    assert.match(posted[0], /^\*highwater is live\*/);
  });

  it("A3: a person's close of a card alert stands while the card is still near its limit", async () => {
    await upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" }]);
    const posted: string[] = [];
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /Card near limit/.test(t)).length, 1);
    const id = (await db.query<{ id: number }>("select id from alert where check_name = 'card_limit'")).rows[0].id;
    assert.equal(await recordAction(db, id, "closed", "2026-12-12", "cli"), true);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    await run(new Date("2026-12-13T21:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /Card near limit/.test(t)).length, 1, posted.join("\n---\n"));
    const rows = (await db.query<{ state: string; action_by: string | null }>("select state, action_by from alert where check_name = 'card_limit'")).rows;
    assert.deepEqual(rows, [{ state: "closed", action_by: "cli" }]);
  });

  it("Notion Acknowledged on an alert the collector closed does not reopen it, and CLOSED is never posted", async () => {
    const notion = fakeNotion();
    const card = (available: number) => upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available, period: null, currency: "USD" }]);
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted), notion.api);
    notion.person("card_limit|", "Acknowledged");
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted), notion.api);
    assert.equal((await db.query<{ state: string }>("select state from alert")).rows[0].state, "acknowledged");
    await card(900); // the card is paid down: the condition clears
    await run(new Date("2026-12-12T22:00:00Z"), slack(posted), notion.api);
    await run(new Date("2026-12-12T23:00:00Z"), slack(posted), notion.api);
    await run(new Date("2026-12-13T00:00:00Z"), slack(posted), notion.api);
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 0, posted.join("\n---\n"));
    assert.equal((await db.query<{ state: string }>("select state from alert")).rows[0].state, "closed");
  });

  const card = (available: number) => upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available, period: null, currency: "USD" }]);
  const near = (posted: string[]) => posted.filter((t) => /Card near limit/.test(t) && !/^\*CLOSED\*/.test(t)).length;

  it("an acknowledged alert the collector closed is not a person's close: the condition coming back posts again", async () => {
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    const id = (await db.query<{ id: number }>("select id from alert")).rows[0].id;
    assert.equal(await recordAction(db, id, "acknowledged", "2026-12-12", "cli"), true);
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 0, posted.join("\n---\n"));
    assert.equal((await db.query<{ state: string }>("select state from alert")).rows[0].state, "closed");
    // A person cannot turn the collector's close into their own decision.
    assert.equal(await recordAction(db, id, "re-baselined", "2026-12-13", "cli"), false);
    await card(40);
    await run(new Date("2026-12-13T21:00:00Z"), slack(posted));
    assert.equal(near(posted), 2, posted.join("\n---\n"));
  });

  it("a condition that clears and comes back on the same local day posts again (and closes again)", async () => {
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    await card(40);
    await run(new Date("2026-12-12T22:00:00Z"), slack(posted));
    assert.equal(near(posted), 2, posted.join("\n---\n"));
    await card(900);
    await run(new Date("2026-12-12T23:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 0, posted.join("\n---\n"));
    // The same local day reuses the alert: it reopened, and is closed again.
    assert.deepEqual((await db.query<{ state: string }>("select state from alert")).rows.map((r) => r.state), ["closed"]);
  });

  it("the close of an alert a live run announced is stored by a dry run too: CLOSED goes to the digest, never posted", async () => {
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), new LogOutputs(() => {}));
    assert.equal((await db.query<{ state: string }>("select state from alert")).rows[0].state, "closed");
    await run(new Date("2026-12-12T22:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 0, posted.join("\n---\n"));
    assert.equal((await db.query<{ state: string }>("select state from alert")).rows[0].state, "closed");
  });

  it("an announced card alert's close is listed by that night's digest (CLOSED is never posted on its own)", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-12", null);
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    assert.deepEqual((await db.query<{ state: string }>("select state from alert where check_name = 'card_limit'")).rows.map((r) => r.state), ["closed"]);
    // Dec 12, 11:59:30 PM PST: the digest is due.
    await run(new Date("2026-12-13T07:59:30Z"), slack(posted));
    const digests = posted.filter((t) => /^\*Spend digest\*/.test(t));
    assert.equal(digests.length, 1, posted.join("\n---\n"));
    assert.match(digests[0], /Closed since yesterday: Card near limit/);
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 0, posted.join("\n---\n"));
  });

  /** The digests posted, in order. */
  const digestsOf = (posted: string[]) => posted.filter((t) => /^\*Spend digest\*/.test(t));

  it("a close a run noticed after midnight UTC is listed by that night's digest only, not by the next one too", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-12", null);
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    // Dec 12, 10 PM PST (Dec 13 in UTC, the vendor day): the card is paid down.
    await card(900);
    await run(new Date("2026-12-13T06:00:00Z"), slack(posted));
    // The Dec 12 digest (11:59:30 PM PST), then the Dec 13 one.
    await run(new Date("2026-12-13T07:59:30Z"), slack(posted));
    await run(new Date("2026-12-14T07:59:30Z"), slack(posted));
    const digests = digestsOf(posted);
    assert.equal(digests.length, 2, posted.join("\n---\n"));
    assert.deepEqual(digests.map((d) => /Closed since yesterday: Card near limit/.test(d)), [true, false], digests.join("\n---\n"));
  });

  it("a close a run noticed after one digest is listed by the next one, once", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-12", null);
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    await run(new Date("2026-12-13T07:59:30Z"), slack(posted));
    // Dec 13: near its limit again (a new alert), then paid down again.
    await card(40);
    await run(new Date("2026-12-13T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-13T21:00:00Z"), slack(posted));
    await run(new Date("2026-12-14T07:59:30Z"), slack(posted));
    const closedLines = digestsOf(posted).map((d) => d.split("\n").filter((l) => l.startsWith("Closed since yesterday")));
    assert.deepEqual(closedLines, [["Closed since yesterday: Card near limit"], ["Closed since yesterday: Card near limit"]], posted.join("\n---\n"));
  });

  it("a close that posted nothing (the alert was never announced) is not listed by the digest as closed", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-12", null);
    await card(40);
    // A dry run records the alert: never announced.
    await run(new Date("2026-12-12T20:00:00Z"), new LogOutputs(() => {}));
    const posted: string[] = [];
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    assert.deepEqual((await db.query<{ state: string }>("select state from alert where check_name = 'card_limit'")).rows.map((r) => r.state), ["closed"]);
    await run(new Date("2026-12-13T07:59:30Z"), slack(posted));
    const digests = digestsOf(posted);
    assert.equal(digests.length, 1, posted.join("\n---\n"));
    assert.doesNotMatch(digests[0], /Card near limit/);
  });

  it("a week over week alert whose episode opened days before is listed once as new: by the next digest, not the one after", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    // Two weeks at $100 a day, then a week at $200, read late: the episode opened days before the run that noticed it.
    await upsertFacts(db, "ci", "metered", daily("web", "2026-11-21", "2026-12-11", (d) => (d >= "2026-12-05" ? 200 : 100)), 2, "2026-12-11");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-11", null);
    const posted: string[] = [];
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    const wow = (await loadAlerts(db)).filter((r) => r.check === "week_over_week");
    assert.ok(wow.length > 0 && wow.every((r) => r.openedOn < "2026-12-12"), `control: opened before Dec 12: ${wow.map((r) => r.openedOn)}`);
    await run(new Date("2026-12-13T07:59:30Z"), slack(posted));
    await run(new Date("2026-12-14T07:59:30Z"), slack(posted));
    const digests = digestsOf(posted);
    assert.equal(digests.length, 2, posted.join("\n---\n"));
    assert.deepEqual(digests.map((d) => /New since yesterday: .*Week over week/.test(d)), [true, false], digests.join("\n---\n"));
  });

  it("a digest-only alert that opens in the go-live run is listed once as new: by the next digest", async () => {
    // No dry run before: the week over week alert is new at go-live, so the summary (alerts already open) leaves it out.
    await upsertFacts(db, "ci", "metered", daily("web", "2026-11-21", "2026-12-11", (d) => (d >= "2026-12-05" ? 200 : 100)), 2, "2026-12-11");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-11", null);
    const posted: string[] = [];
    // The go-live run (Dec 12, noon PST): it posts the summary, which stands in for the Dec 12 digest.
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    assert.match(posted[0] ?? "", /^\*highwater is live\*/, posted.join("\n---\n"));
    assert.doesNotMatch(posted[0], /Week over week/);
    const wow = (await loadAlerts(db)).filter((r) => r.check === "week_over_week");
    assert.ok(wow.length > 0 && wow.every((r) => r.noticedAt != null), `control: go-live noticed the week over week alert: ${wow.map((r) => r.noticedAt)}`);
    // The Dec 13 digest, then the Dec 14 one.
    await run(new Date("2026-12-14T07:59:30Z"), slack(posted));
    await run(new Date("2026-12-15T07:59:30Z"), slack(posted));
    const digests = digestsOf(posted);
    assert.equal(digests.length, 2, posted.join("\n---\n"));
    assert.deepEqual(digests.map((d) => /New since yesterday: .*Week over week/.test(d)), [true, false], digests.join("\n---\n"));
    assert.equal(posted.filter((t) => /Week over week/.test(t) && !/^\*Spend digest\*/.test(t)).length, 0, posted.join("\n---\n"));
  });

  it("a digest that failed to post is retried with the same new and closed lines: nothing noticed meanwhile is dropped", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    await finishRun(db, await startRun(db, "ci", new Date("2026-12-12T19:00:00Z")), true, 1, 0, "2026-12-12", null);
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), slack(posted));
    // The Dec 12 digest fails; the next run that day (11:59:50 PM PST) posts it.
    const down = new SlackOutputs(new Map([["alerts", HOOK]]), async () => ({ ok: false, status: 500, json: async () => ({}) }), () => {}, async () => {});
    await run(new Date("2026-12-13T07:59:30Z"), down);
    await run(new Date("2026-12-13T07:59:50Z"), slack(posted));
    await run(new Date("2026-12-14T07:59:30Z"), slack(posted));
    const digests = digestsOf(posted);
    assert.equal(digests.length, 2, posted.join("\n---\n"));
    assert.deepEqual(digests.map((d) => /Closed since yesterday: Card near limit/.test(d)), [true, false], digests.join("\n---\n"));
  });

  it("a week over week alert (digest only) plans one 'opened' for its episode, not one each run", async () => {
    await db.query("insert into marker (name) values ('live#started')");
    // Two weeks at $100 a day, then a week at $200: week over week (1.5x, over $500), under the spike factor.
    await upsertFacts(db, "ci", "metered", daily("web", "2026-11-21", "2026-12-11", (d) => (d >= "2026-12-05" ? 200 : 100)), 2, "2026-12-11");
    const logs: Record<string, unknown>[] = [];
    const posted: string[] = [];
    for (const t of ["2026-12-12T20:00:00Z", "2026-12-12T21:00:00Z", "2026-12-12T22:00:00Z"]) {
      await collectOnce({ config: CONFIG, db, env, now: new Date(t), fetchImpl: noFetch, log: (m) => logs.push(m), outputs: slack(posted), notion: null, only: ["none"] });
    }
    const wow = (l: Record<string, unknown>) => String(l.key ?? l.alert).startsWith("week_over_week|");
    const open = (await loadAlerts(db)).filter((r) => r.check === "week_over_week" && r.state === "open").map((r) => r.alertKey).sort();
    assert.ok(open.length > 0, "control: week over week opened");
    // Each alert: one "opened" (the first run), then nothing; one alert_not_posted.
    const transitions = logs.filter((l) => l.event === "alert_transition" && wow(l));
    assert.deepEqual(transitions.map((l) => [l.key, l.notice]).sort(), open.map((k) => [k, "opened"]));
    assert.deepEqual(logs.filter((l) => l.event === "alert_not_posted" && wow(l)).map((l) => l.alert).sort(), open);
    assert.equal(posted.filter((t) => /week over week/i.test(t)).length, 0, posted.join("\n---\n"));
  });

  it("a second open card alert on one card is not closed as merged into a payment problem", async () => {
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack([]));
    const [a] = await loadAlerts(db);
    // An older open row on the same card (as an earlier release could leave it).
    await saveAlert(db, { ...a, id: null, alertKey: a.alertKey.replace(/\|[^|]+$/, "|2026-12-10"), openedOn: "2026-12-10", notionPageId: null });
    await run(new Date("2026-12-12T21:00:00Z"), slack([]));
    const rows = await loadAlerts(db);
    assert.equal(rows.length, 2, "control: two rows");
    assert.deepEqual(rows.filter((r) => r.closeReason === PAYMENT_MERGED).map((r) => r.alertKey), []);
    assert.equal(rows.find((r) => r.alertKey === a.alertKey)?.state, "open", "the announced alert carries the card");
  });

  it("recordAction does not reopen a closed alert as acknowledged", async () => {
    await upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" }]);
    await run(new Date("2026-12-12T20:00:00Z"), slack([]));
    const id = (await db.query<{ id: number }>("select id from alert")).rows[0].id;
    await db.query("update alert set state = 'closed', closed_on = '2026-12-12', close_reason = 'resolved' where id = $1", [id]);
    assert.equal(await recordAction(db, id, "acknowledged", "2026-12-12", "notion"), false);
    const r = (await db.query<{ state: string; action_by: string | null }>("select state, action_by from alert where id = $1", [id])).rows[0];
    assert.deepEqual(r, { state: "closed", action_by: null });
  });

  it("A18: the store keeps announcements and Notion page ids that only markSent and setNotionPageId write", async () => {
    await upsertCards(db, "brex", [{ externalId: "c1", name: "Ops", limit: 1000, available: 40, period: null, currency: "USD" }]);
    await run(new Date("2026-12-12T20:00:00Z"), slack([]));
    const [a] = await loadAlerts(db);
    assert.ok(a.id != null && a.sentLevel > 0, "the live post marked it sent");
    await setNotionPageId(db, a.id!, "page-9");
    // A plan that carries stale sent fields and no page id changes neither.
    await saveAlert(db, { ...a, sentLevel: 0, lastSentDay: null, notionPageId: null, level: 1 });
    const [b] = await loadAlerts(db);
    assert.equal(b.sentLevel, a.sentLevel);
    assert.equal(b.lastSentDay, a.lastSentDay);
    assert.equal(b.notionPageId, "page-9");
    assert.equal(b.level, 1);
    await markSent(db, b.id!, 3, "2026-12-13", new Date("2026-12-13T20:00:00Z"));
    assert.equal((await loadAlerts(db))[0].sentLevel, 3);
  });
});

/** A metered service, a card billed service and an invoice billed service (PAYMENTS_OFF: the same, payment checks off). */
const BILLED_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
  brex: { type: brex, auth: { token_env: TEST_BREX } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
  railway: { name: Railway, category: hosting, primary_connector: brex, cost_type: card }
  vendorx: { name: Vendor X, category: collaboration, primary_connector: brex, cost_type: invoice }
alerts: { default_route: alerts }
outputs:
  slack: { channels: { alerts: { webhook_env: TEST_SLACK } } }
  digest: { time: "23:59" }
`;
const BILLED = parseConfig(BILLED_YAML);
const PAYMENTS_OFF = parseConfig(`${BILLED_YAML}checks: { payment: { enabled: false } }\n`);
const BILLED_NOTION = parseConfig(BILLED_YAML.replace("  digest:", "  notion: { alerts_database_id: 0123456789abcdef0123456789abcdef }\n  digest:"));

/** The 12:09 AM PST run of Dec 14 (a dry run: nothing is posted). */
const NOW_14 = new Date("2026-12-14T08:09:00Z");

/**
 * One dry run: its summary, its log and the messages it would post. A run that is not good (CollectSummary.good), or that
 * logged an error or a failure, fails the test, so a run that broke is never read as one that closed nothing.
 */
async function dryRun(db: Db, config = BILLED) {
  const logs: Record<string, unknown>[] = [];
  const outputs = new LogOutputs(() => {});
  const summary = await collectOnce({ config, db, env: { ...env, TEST_BREX: "placeholder" }, now: NOW_14, fetchImpl: noFetch, log: (m) => logs.push(m), outputs, notion: null, only: ["none"] });
  const broke = logs.filter((l) => "error" in l || /error|fail/i.test(String(l.event)));
  assert.deepEqual(broke, [], "the run logged no error");
  assert.equal(summary.good, true, `the run was good: ${JSON.stringify(logs)}`);
  return { summary, logs, messages: outputs.messages.map((m) => m.text) };
}

/** An open alert as stored, never posted (markSent records a post: then its close posts a CLOSED notice). */
function openAlert(check: string, scopeKey: string, o: { day?: string; evidence?: Record<string, unknown> } = {}): AlertRow {
  const day = o.day ?? "2026-12-14";
  return {
    id: null,
    alertKey: `${check}|${scopeKey}|${day}`,
    check,
    scopeKey,
    scopeLabel: scopeKey,
    level: 3,
    peakLevel: 3,
    sentLevel: 0,
    state: "open",
    openedOn: day,
    lastFlaggedOn: day,
    closedOn: null,
    closeReason: null,
    actionOn: null,
    actionBy: null,
    evidence: o.evidence ?? {},
    owner: null,
    notionPageId: null,
    lastSentDay: null,
  };
}

/** A fresh database for these runs: the billed services, a good earlier run (so a run is good), and metered spend. */
async function freshBilledDb(db: Db): Promise<void> {
  await db.query("drop schema if exists public cascade; create schema public");
  await migrate(db, MIGRATIONS);
  await syncRegistry(db, BILLED);
  await finishRun(db, await startRun(db, "ci", new Date("2026-12-14T07:00:00Z")), true, 1, 0, "2026-12-14", null);
  // Metered spend so the run has a window; Railway and Vendor X have no facts in it unless a test adds them.
  await upsertFacts(db, "ci", "metered", daily("web", "2026-10-01", "2026-12-14", () => 80), 2, "2026-12-14");
}

/**
 * Spike and week over week skip card and invoice billed services; an open alert they no longer produce closes with that
 * reason, never "corrected by vendor", whether or not the service has data in the evaluated window.
 */
describe("trend-skipped alerts close with their reason, on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => freshBilledDb(db));
  after(async () => db?.end());

  const closedAs = async (a: AlertRow) => {
    await saveAlert(db, a);
    await dryRun(db);
    const r = (await loadAlerts(db)).find((x) => x.alertKey === a.alertKey);
    return [r?.state, r?.closeReason];
  };
  const charge = (service: string, date: string, amount: number): FactInput => ({ service, date, kind: "usage", basis: "charge", path: [{ kind: "card", id: "c1", name: `${service} card` }], list: amount, discount: 0, net: amount, currency: "USD", quantity: null, unit: null });

  it("a card billed service's open spike with no data in the window closes as trend-skipped", async () => {
    assert.deepEqual(await closedAs(openAlert("spike", "service:railway")), ["closed", TREND_SKIPS_BILLED]);
  });

  it("an invoice billed service's open spike with no data in the window closes as trend-skipped", async () => {
    assert.deepEqual(await closedAs(openAlert("spike", "service:vendorx")), ["closed", TREND_SKIPS_BILLED]);
  });

  it("a card billed service's open week-over-week alert, with its charge in the window, closes as trend-skipped", async () => {
    await upsertFacts(db, "brex", "card", [charge("railway", "2026-11-14", 1850), charge("railway", "2026-12-14", 1950)], 2, "2026-12-14");
    assert.deepEqual(await closedAs(openAlert("week_over_week", "service:railway")), ["closed", TREND_SKIPS_BILLED]);
  });

  it("a card billed service's contributor's open spike, with its charge in the window, closes as trend-skipped", async () => {
    await upsertFacts(db, "brex", "card", [charge("railway", "2026-11-14", 1850), charge("railway", "2026-12-14", 1950)], 2, "2026-12-14");
    const { rows } = await db.query<{ id: number }>("select id from contributor where service_id = 'railway' and kind = 'card'");
    assert.equal(rows.length, 1, "the charge's card contributor is stored");
    assert.deepEqual(await closedAs(openAlert("spike", `contributor:railway:card:${rows[0].id}`)), ["closed", TREND_SKIPS_BILLED]);
  });

  it("a metered service's vanished spike is still 'corrected by vendor'", async () => {
    assert.deepEqual(await closedAs(openAlert("spike", "service:ci-runner")), ["closed", "corrected by vendor"]);
  });

  it("a spike whose key names no registered service closes as such, and the run logs the key", async () => {
    await saveAlert(db, openAlert("spike", "service:gone"));
    const { logs } = await dryRun(db);
    const r = (await loadAlerts(db)).find((x) => x.alertKey === "spike|service:gone|2026-12-14");
    assert.deepEqual([r?.state, r?.closeReason], ["closed", SCOPE_UNREGISTERED]);
    assert.deepEqual(logs.filter((l) => l.event === "scope_key_unresolved"), [{ event: "scope_key_unresolved", key: "service:gone" }]);
  });

  it("a posted trend-skipped alert produces its CLOSED notice with the reason, for the digest (not posted)", async () => {
    await markSent(db, await saveAlert(db, openAlert("spike", "service:railway")), 3, "2026-12-14", new Date("2026-12-14T08:05:00Z"));
    const { logs, messages } = await dryRun(db);
    const t = logs.find((l) => l.event === "alert_transition" && l.key === "spike|service:railway|2026-12-14");
    assert.equal(t?.notice, "closed", JSON.stringify(t));
    assert.equal(t?.reason, `closed: ${TREND_SKIPS_BILLED}`);
    assert.ok(!messages.some((m) => m.startsWith("*CLOSED*")), messages.join("\n"));
  });
});

/**
 * An open alert on a decline that tried $0.00 (a card check) closes as one. The decline is looked up by its scope key
 * (connector and event id) in payment_event, whatever its age and whether or not payment checks run: the alert's evidence
 * never says it (an alert on a card check was opened by an earlier release, before `attempted`). A $0.00 not known to be
 * tried (a billed $0 stored before this release and not read since, or a billing email's first dollar figure) is not one.
 */
describe("$0.00 decline alerts close with their reason, on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => freshBilledDb(db));
  after(async () => db?.end());

  /** An alert an earlier release opened on Dec 13 for a decline, with the evidence it recorded then (no `attempted`). */
  const opened = (connector: string, externalId: string, amount: number | null, state: AlertRow["state"] = "open", day = "2026-12-13") => ({
    ...openAlert("payment_failed", `payment:${connector}:${externalId}`, {
      day,
      evidence: { text: "APPLE.COM/BILL: declined", vendor: "APPLE.COM/BILL", type: "declined", amount, reason: "invalid expiration date", card: null, cardLast4: null, cardholder: null, declining_since: "2026-12-14T03:40:00.000Z" },
    }),
    state,
  });
  /**
   * A decline as stored: `attempted` true when the amount is what the merchant tried (a card ledger read by this
   * release); undefined (stored null) when it is not known: a decline stored before this release, or a billing email.
   */
  const seen = (connector: string, externalId: string, amount: number, attempted: boolean | undefined, seenAt = "2026-12-14T03:40:00Z") =>
    upsertPaymentEvents(db, connector, [{ externalId, vendor: "APPLE.COM/BILL", type: "declined", amount, currency: "USD", card: null, seenAt: new Date(seenAt), summary: "card declined at APPLE.COM/BILL", attempted }]);
  const after_ = async (a: AlertRow, config = BILLED) => {
    await saveAlert(db, a);
    await dryRun(db, config);
    const r = (await loadAlerts(db)).find((x) => x.alertKey === a.alertKey);
    return [r?.state, r?.closeReason];
  };

  it("a $0 card decline's open alert, the decline in the window, closes as a $0 decline", async () => {
    await seen("brex", "decline:expense_a", 0, true);
    assert.deepEqual(await after_(opened("brex", "decline:expense_a", 0)), ["closed", ZERO_DECLINE_NOT_FAILED]);
  });

  it("a $0 card decline's open alert, the decline older than the loaded window, closes as a $0 decline", async () => {
    await seen("brex", "decline:expense_a", 0, true, "2026-11-01T03:40:00Z");
    assert.deepEqual(await after_(opened("brex", "decline:expense_a", 0)), ["closed", ZERO_DECLINE_NOT_FAILED]);
  });

  it("a $0 card decline's open alert closes as a $0 decline when payment checks are off", async () => {
    await seen("brex", "decline:expense_a", 0, true);
    assert.deepEqual(await after_(opened("brex", "decline:expense_a", 0), PAYMENTS_OFF), ["closed", ZERO_DECLINE_NOT_FAILED]);
  });

  it("an acknowledged $0 card decline alert closes as a $0 decline too", async () => {
    await seen("brex", "decline:expense_a", 0, true);
    assert.deepEqual(await after_(opened("brex", "decline:expense_a", 0, "acknowledged")), ["closed", ZERO_DECLINE_NOT_FAILED]);
  });

  it("a posted $0 card decline alert produces its CLOSED notice with the reason, for the digest (not posted)", async () => {
    await seen("brex", "decline:expense_a", 0, true);
    await markSent(db, await saveAlert(db, opened("brex", "decline:expense_a", 0)), 1, "2026-12-13", new Date("2026-12-14T04:08:00Z"));
    const { logs, messages } = await dryRun(db);
    const t = logs.find((l) => l.event === "alert_transition" && l.key === "payment_failed|payment:brex:decline:expense_a|2026-12-13");
    assert.equal(t?.notice, "closed", JSON.stringify(t));
    assert.equal(t?.reason, `closed: ${ZERO_DECLINE_NOT_FAILED}`);
    assert.ok(!messages.some((m) => m.startsWith("*CLOSED*")), messages.join("\n"));
  });

  it("a decline that tried money, older than the loaded window, closes as aged out (not as resolved, nor as a $0 decline)", async () => {
    await seen("brex", "decline:expense_b", 42, true, "2026-11-01T03:40:00Z");
    assert.deepEqual(await after_(opened("brex", "decline:expense_b", 42, "open", "2026-10-31")), ["closed", PAYMENT_AGED_OUT]);
  });

  it("a decline stored before this release with the billed $0 stays open while in the window, and is not closed as a $0 decline after", async () => {
    await seen("brex", "decline:expense_old", 0, undefined);
    assert.deepEqual(await after_(opened("brex", "decline:expense_old", 0)), ["open", null]);
    await seen("brex", "decline:expense_old", 0, undefined, "2026-11-01T03:40:00Z");
    assert.deepEqual(await after_(opened("brex", "decline:expense_old", 0, "open", "2026-10-31")), ["closed", PAYMENT_AGED_OUT]);
  });

  it("a billing-mail decline read as $0.00 stays open while in the window, and closes as aged out (not resolved) once it ages out", async () => {
    await seen("billing-mail", "mail-msg-0001", 0, undefined);
    assert.deepEqual(await after_(opened("billing-mail", "mail-msg-0001", 0)), ["open", null]);
    // The same decline, now older than the loaded window.
    await seen("billing-mail", "mail-msg-0001", 0, undefined, "2026-11-01T03:40:00Z");
    assert.deepEqual(await after_(opened("billing-mail", "mail-msg-0001", 0, "open", "2026-10-31")), ["closed", PAYMENT_AGED_OUT]);
  });

  it("an open decline alert whose event is no longer stored closes as such, not 'resolved', and the run logs it", async () => {
    await saveAlert(db, opened("brex", "decline:expense_gone", 42));
    const { logs } = await dryRun(db);
    const r = (await loadAlerts(db)).find((x) => x.alertKey === "payment_failed|payment:brex:decline:expense_gone|2026-12-13");
    assert.deepEqual([r?.state, r?.closeReason], ["closed", PAYMENT_EVENT_MISSING]);
    assert.deepEqual(logs.filter((l) => l.event === "payment_alert_event_missing"), [{ event: "payment_alert_event_missing", key: "payment:brex:decline:expense_gone" }]);
  });

  it("the dashboard's payment list keeps a billed $0.00 stored before this release and a billing email's $0.00: neither is a card check", async () => {
    await seen("brex", "decline:expense_old", 0, undefined);
    await seen("billing-mail", "mail-msg-0001", 0, undefined);
    await seen("brex", "decline:expense_check", 0, true);
    const shown = await readPaymentEvents(db, new Date("2026-11-14T00:00:00Z"));
    assert.deepEqual(shown.map((e) => e.externalId).sort(), ["decline:expense_old", "mail-msg-0001"]);
  });

  it("the dashboard's payment list leaves card checks out before its row limit, so a real decline behind them still shows", async () => {
    await seen("brex", "decline:expense_real", 42, true, "2026-12-10T12:00:00Z");
    const checks = Array.from({ length: PAYMENT_EVENT_LIMIT + 5 }, (_, i) => ({ externalId: `decline:expense_check_${i}`, vendor: "APPLE.COM/BILL", type: "declined" as const, amount: 0, currency: "USD", card: null, seenAt: new Date(Date.UTC(2026, 11, 13, 0, i)), summary: "card declined at APPLE.COM/BILL", attempted: true }));
    await upsertPaymentEvents(db, "brex", checks);
    const shown = await readPaymentEvents(db, new Date("2026-11-14T00:00:00Z"));
    assert.deepEqual(shown.map((e) => e.externalId), ["decline:expense_real"]);
  });
});

/**
 * One card-check definition: db.ts CARD_CHECK_SQL (the dashboard's list) and evaluate.ts isZeroDecline (alerts, runs,
 * levels) agree on every (type, attempted, amount, currency) combination, NULLs included, on real Postgres. And migration
 * 008's check holds `attempted` true to a USD decline with an amount that is not negative; whole cents are held before
 * the write (db.ts upsertPaymentEvents), since numeric(18,2) rounds before any check sees the value.
 */
describe("the card check: one definition in SQL and TypeScript, and what `attempted` may hold, on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await freshBilledDb(db);
  });
  after(async () => db?.end());

  it("CARD_CHECK_SQL and isZeroDecline agree on every combination", async () => {
    const rows: { type: string; attempted: boolean | null; amount: number | null; currency: string | null }[] = [];
    for (const type of ["declined", "failed", "succeeded"])
      for (const attempted of [true, false, null])
        for (const amount of [0, -0, 0.01, 5, -5, null])
          for (const currency of ["USD", "EUR", null]) rows.push({ type, attempted, amount, currency });
    const r = await db.query<{ i: number; card_check: boolean | null; kept: boolean }>(
      `select i, ${CARD_CHECK_SQL} as card_check, coalesce(not ${CARD_CHECK_SQL}, false) as kept
         from unnest($1::text[], $2::boolean[], $3::numeric[], $4::text[]) with ordinality as t(type, attempted, amount, currency, i) order by i`,
      [rows.map((x) => x.type), rows.map((x) => x.attempted), rows.map((x) => x.amount), rows.map((x) => x.currency)],
    );
    assert.equal(r.rows.length, rows.length);
    const disagree = rows.filter((x, k) => r.rows[k].card_check !== isZeroDecline(x) || r.rows[k].kept === isZeroDecline(x));
    assert.deepEqual(disagree, [], "SQL and TypeScript disagree (or SQL yields null, which `not` would drop)");
    assert.equal(rows.filter((x) => isZeroDecline(x)).length, 6, "control: the card checks are the attempted $0 (and -0) declines, any currency");
  });

  const event = (externalId: string, o: Partial<PaymentEventInput>): PaymentEventInput => ({ externalId, vendor: "EXAMPLE*STORE", type: "declined", amount: 0, currency: "USD", card: null, seenAt: new Date("2026-12-14T03:40:00Z"), summary: "card declined at EXAMPLE*STORE", attempted: true, ...o });
  const insert = (e: PaymentEventInput) =>
    db.query("insert into payment_event (connector, external_id, vendor, type, amount, currency, card, summary, seen_at, attempted) values ('brex', $1, $2, $3, $4, $5, null, $6, $7, $8)", [e.externalId, e.vendor, e.type, e.amount, e.currency, e.summary, e.seenAt, e.attempted ?? null]);

  it("the check refuses `attempted` true on a non-decline, a null amount, a non-USD amount or a negative amount", async () => {
    for (const [id, o] of [["c-failed", { type: "failed" }], ["c-null", { amount: null }], ["c-eur", { currency: "EUR" }], ["c-nocur", { currency: null }], ["c-neg", { amount: -5 }]] as const) {
      await assert.rejects(insert(event(id, o as Partial<PaymentEventInput>)), (e: { code?: string; constraint?: string }) => e.code === "23514" && e.constraint === "payment_event_attempted_check", id);
    }
    await insert(event("c-ok", {}));
    await insert(event("c-legacy", { attempted: undefined, amount: -5, currency: null }));
    await insert(event("c-unknown", { attempted: false, amount: null, currency: null }));
    assert.equal((await db.query("select count(*)::int as n from payment_event where external_id like 'c-%'")).rows[0].n, 3, "control: valid rows are stored");
  });

  it("upsertPaymentEvents refuses a fraction of a cent marked attempted before writing any row of the batch", async () => {
    await assert.rejects(upsertPaymentEvents(db, "brex", [event("f-ok", { amount: 1 }), event("f-frac", { amount: 0.004 })]), /f-frac/);
    assert.equal((await db.query("select count(*)::int as n from payment_event where external_id like 'f-%'")).rows[0].n, 0);
    assert.equal(await upsertPaymentEvents(db, "brex", [event("f-ok", { amount: 1 }), event("f-cents", { amount: 0.07 }), event("f-frac-unknown", { amount: 0.004, attempted: false })]), 3);
  });

  it("loadPaymentEventsByScope finds events by their alert keys, external ids holding ':' included, and nothing else", async () => {
    await upsertPaymentEvents(db, "brex", [event("decline:s:1", { amount: 3 }), event("decline:s2", { amount: 4 })]);
    await upsertPaymentEvents(db, "billing-mail", [event("decline:s:1", { attempted: undefined, amount: 9 })]);
    const got = await loadPaymentEventsByScope(db, ["payment:brex:decline:s:1", "payment:billing-mail:decline:s:1", "payment:brex:nope", "service:brex", "payment:brex"]);
    assert.deepEqual(got.map((e) => `${e.connector}|${e.externalId}|${e.amount}`).sort(), ["billing-mail|decline:s:1|9", "brex|decline:s:1|3"]);
  });
});

/**
 * The payment alert life cycle on Postgres, live (posts go to an in-memory Slack): the case recorded on Dec 14, one
 * merchant declining the same $4,000 on one card four times in three seconds with two reasons. Invented ids and card.
 */
describe("one payment problem, one alert, on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => freshBilledDb(db));
  after(async () => db?.end());

  const attempt = (n: number, seenAt: string, reason: string): PaymentEventInput => ({ externalId: `decline:expense_s${n}`, vendor: "EXAMPLE AI", type: "declined", amount: 4000, currency: "USD", card: "card-s", cardLast4: "0000", cardholder: "Example Holder", reason, seenAt: new Date(seenAt), summary: "card declined at EXAMPLE AI", attempted: true });
  const FOUR = [
    attempt(1, "2026-12-14T17:06:29Z", "wrong security code (CVV)"),
    attempt(2, "2026-12-14T17:06:30Z", "card budget limit reached"),
    attempt(3, "2026-12-14T17:06:31Z", "wrong security code (CVV)"),
    attempt(4, "2026-12-14T17:06:32Z", "card budget limit reached"),
  ];
  /** One live run at `now`: the payment alerts it posted (the test source, never read, goes stale on its own). */
  const live = async (now: string, notion: NotionApi | null = null) => {
    const posted: string[] = [];
    await collectOnce({ config: notion ? BILLED_NOTION : BILLED, db, env: { ...env, TEST_BREX: "placeholder" }, now: new Date(now), fetchImpl: noFetch, log: () => {}, outputs: slack(posted), notion, only: ["none"] });
    return posted.filter((t) => /Payment problem/.test(t));
  };
  const paymentAlerts = async () => (await loadAlerts(db)).filter((r) => r.check === "payment_failed");

  it("posts one alert for the four attempts, no nightly repeat, and closes 7 days on as aged out, quietly, never as resolved", async () => {
    await live("2026-12-14T16:07:00Z"); // go-live, before the declines
    await upsertPaymentEvents(db, "brex", FOUR);
    const first = await live("2026-12-14T17:07:00Z");
    assert.equal(first.filter((t) => /Payment problem: EXAMPLE AI/.test(t)).length, 1, first.join("\n---\n"));
    assert.equal((await paymentAlerts()).length, 1);
    // Every run through the next 6 nights, 12:07 AM PST included: nothing posts.
    for (const day of ["15", "16", "17", "18", "19", "20"]) assert.deepEqual(await live(`2026-12-${day}T08:07:00Z`), [], `Dec ${day}`);
    // Dec 21, 9:07 AM PST: the newest attempt is 7 days old and nothing settled it.
    assert.deepEqual(await live("2026-12-21T17:07:00Z"), []);
    const [a] = await paymentAlerts();
    assert.deepEqual([a.state, a.closeReason], ["closed", PAYMENT_AGED_OUT]);
  });

  it("merges the alerts an earlier release opened per attempt into one, quietly, and keeps the first one's key", async () => {
    await live("2026-12-14T16:07:00Z");
    await upsertPaymentEvents(db, "brex", FOUR);
    // As the earlier release stored them: one announced alert per attempt, its evidence without a problem key.
    for (const e of FOUR) {
      const id = await saveAlert(db, {
        ...openAlert("payment_failed", `payment:brex:${e.externalId}`, { evidence: { text: "EXAMPLE AI: declined", vendor: e.vendor, type: e.type, amount: e.amount, attempted: true, reason: e.reason, card: e.card, cardLast4: e.cardLast4, cardholder: e.cardholder } }),
        scopeLabel: "EXAMPLE AI payment",
      });
      await markSent(db, id, 3, "2026-12-14", new Date("2026-12-14T17:07:00Z"));
    }
    assert.deepEqual(await live("2026-12-16T20:07:00Z"), []);
    const rows = await paymentAlerts();
    assert.deepEqual(rows.map((r) => [r.scopeKey, r.state, r.closeReason]).sort(), [
      ["payment:brex:decline:expense_s1", "open", null],
      ["payment:brex:decline:expense_s2", "closed", PAYMENT_MERGED],
      ["payment:brex:decline:expense_s3", "closed", PAYMENT_MERGED],
      ["payment:brex:decline:expense_s4", "closed", PAYMENT_MERGED],
    ]);
  });

  /** As the earlier release stored an alert per attempt: announced, its evidence without a problem key (nor `attempted`). */
  const legacyAlert = async (e: PaymentEventInput, day = "2026-12-14") => {
    const id = await saveAlert(db, {
      ...openAlert("payment_failed", `payment:brex:${e.externalId}`, { day, evidence: { text: `${e.vendor}: declined`, vendor: e.vendor, type: e.type, amount: e.amount, reason: e.reason, card: e.card, cardLast4: e.cardLast4, cardholder: e.cardholder } }),
      scopeLabel: `${e.vendor} payment`,
    });
    await markSent(db, id, 3, day, new Date(`${day}T17:07:00Z`));
  };

  it("a legacy alert on a $0.00 card check never carries the problem: it closes as a $0 decline, and the problem ages out", async () => {
    await live("2026-12-14T16:07:00Z");
    // Dec 13: the merchant checked the card ($0.00 tried); an earlier release opened an alert on it.
    const check = { ...attempt(0, "2026-12-13T17:00:00Z", "card check"), amount: 0 };
    await upsertPaymentEvents(db, "brex", [check, ...FOUR]);
    await legacyAlert(check, "2026-12-13");
    for (const e of FOUR) await legacyAlert(e);
    assert.deepEqual(await live("2026-12-16T20:07:00Z"), []);
    const byScope = async () => Object.fromEntries((await paymentAlerts()).map((r) => [r.scopeKey.replace("payment:brex:decline:", ""), [r.state, r.closeReason]]));
    assert.deepEqual(await byScope(), {
      expense_s0: ["closed", ZERO_DECLINE_NOT_FAILED],
      expense_s1: ["open", null],
      expense_s2: ["closed", PAYMENT_MERGED],
      expense_s3: ["closed", PAYMENT_MERGED],
      expense_s4: ["closed", PAYMENT_MERGED],
    });
    assert.deepEqual(await live("2026-12-21T17:07:00Z"), []);
    assert.deepEqual((await byScope()).expense_s1, ["closed", PAYMENT_AGED_OUT]);
  });

  it("a problem whose opening event is no longer stored ages out by the problem, not as 'event missing'", async () => {
    await live("2026-12-14T16:07:00Z");
    await upsertPaymentEvents(db, "brex", FOUR);
    await live("2026-12-14T17:07:00Z");
    const [a] = await paymentAlerts();
    assert.equal(a.scopeKey, "payment:brex:decline:expense_s4", "control: the alert opened on the newest attempt");
    await db.query("delete from payment_event where external_id = 'decline:expense_s4'");
    await live("2026-12-15T17:07:00Z");
    assert.deepEqual((await paymentAlerts()).map((r) => r.state), ["open"], "the other attempts keep it open");
    await live("2026-12-21T17:07:00Z");
    assert.deepEqual((await paymentAlerts()).map((r) => [r.state, r.closeReason]), [["closed", PAYMENT_AGED_OUT]]);
  });

  it("a problem whose opening event is no longer stored is resolved by a later successful payment, not 'event missing'", async () => {
    await live("2026-12-14T16:07:00Z");
    await upsertPaymentEvents(db, "brex", FOUR);
    await live("2026-12-14T17:07:00Z");
    assert.equal((await paymentAlerts())[0].scopeKey, "payment:brex:decline:expense_s4", "control: the alert opened on the newest attempt");
    await db.query("delete from payment_event where external_id = 'decline:expense_s4'");
    // Dec 15: the vendor is paid, within the 7 days.
    await upsertPaymentEvents(db, "brex", [{ externalId: "payment:ok_s5", vendor: "EXAMPLE AI", type: "succeeded", amount: 4000, currency: "USD", card: "card-s", seenAt: new Date("2026-12-15T17:00:00Z"), summary: "paid EXAMPLE AI" }]);
    await live("2026-12-15T17:07:00Z");
    assert.deepEqual((await paymentAlerts()).map((r) => [r.state, r.closeReason]), [["closed", "resolved"]]);
  });

  it("with payment checks switched off, an open payment alert closes quietly as such, never as 'resolved'", async () => {
    await live("2026-12-14T16:07:00Z");
    await upsertPaymentEvents(db, "brex", FOUR);
    assert.equal((await live("2026-12-14T17:07:00Z")).length, 1, "control: the problem was posted (announced)");
    const logs: Record<string, unknown>[] = [];
    const posted: string[] = [];
    await collectOnce({ config: PAYMENTS_OFF, db, env: { ...env, TEST_BREX: "placeholder" }, now: new Date("2026-12-15T17:07:00Z"), fetchImpl: noFetch, log: (m) => logs.push(m), outputs: slack(posted), notion: null, only: ["none"] });
    const [a] = await paymentAlerts();
    assert.deepEqual([a.state, a.closeReason], ["closed", PAYMENT_CHECKS_OFF]);
    assert.notEqual(a.closeReason, "resolved");
    const t = logs.find((l) => l.event === "alert_transition" && l.key === a.alertKey);
    assert.equal(t?.notice, null, JSON.stringify(t));
    assert.deepEqual(posted.filter((p) => /Payment problem/.test(p)), []);
  });

  it("closes the Notion row of a quiet close too: aged out, and merged into the one alert", async () => {
    const notion = fakeNotion();
    await live("2026-12-14T16:07:00Z", notion.api);
    await upsertPaymentEvents(db, "brex", FOUR);
    // As the earlier release stored them: one announced alert per attempt, each with its Notion row.
    for (const e of FOUR) {
      const id = await saveAlert(db, {
        ...openAlert("payment_failed", `payment:brex:${e.externalId}`, { evidence: { text: "EXAMPLE AI: declined", vendor: e.vendor, type: e.type, amount: e.amount, attempted: true, reason: e.reason, card: e.card, cardLast4: e.cardLast4, cardholder: e.cardholder } }),
        scopeLabel: "EXAMPLE AI payment",
      });
      await markSent(db, id, 3, "2026-12-14", new Date("2026-12-14T17:07:00Z"));
    }
    for (const r of await paymentAlerts()) {
      const page = (await notion.api.call("create", "POST", "/pages", { properties: { "Alert ID": { rich_text: [{ text: { content: r.alertKey } }] }, State: { select: { name: "Open" } } } })) as { id: string };
      await setNotionPageId(db, r.id!, page.id);
    }
    assert.deepEqual(notion.states("payment_failed|").sort(), ["Open", "Open", "Open", "Open"]);
    // Dec 16: the three per-attempt alerts merge into the first, quietly. Their rows close.
    assert.deepEqual(await live("2026-12-16T20:07:00Z", notion.api), []);
    assert.deepEqual(notion.states("payment_failed|").sort(), ["Closed", "Closed", "Closed", "Open"]);
    // Dec 21: no new attempt for 7 days, closed quietly as aged out. Its row closes too.
    assert.deepEqual(await live("2026-12-21T17:07:00Z", notion.api), []);
    const [a] = (await paymentAlerts()).filter((r) => r.closeReason === PAYMENT_AGED_OUT);
    assert.ok(a, "the one alert aged out");
    assert.deepEqual(notion.states("payment_failed|").sort(), ["Closed", "Closed", "Closed", "Closed"]);
  });
});
