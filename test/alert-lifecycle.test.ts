import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, finishRun, migrate, startRun, syncRegistry, upsertCards, upsertFacts, type Db } from "../src/db.ts";
import type { NotionApi } from "../src/notion-http.ts";
import { LogOutputs, SlackOutputs } from "../src/outputs/sinks.ts";
import { loadAlerts, markSent, recordAction, saveAlert, setNotionPageId } from "../src/spend/alert-store.ts";
import { TREND_SKIPS_MONTHLY, type AlertRow } from "../src/spend/alerts.ts";
import { collectOnce } from "../src/spend/run.ts";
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
    assert.deepEqual(posted.filter((t) => /^\*(WARN|URGENT|CRITICAL)\* (Spike|Month running over|Week over week|Card near limit: card Ops)/.test(t)), [], posted.join("\n---\n"));
    assert.equal(posted.filter((t) => /^\*URGENT\* Card near limit: card Infra/.test(t)).length, 1, posted.join("\n---\n"));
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

  it("Notion Acknowledged on an alert the collector closed does not reopen it or repeat CLOSED", async () => {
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
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 1, posted.join("\n---\n"));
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
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 1, posted.join("\n---\n"));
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
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 2, posted.join("\n---\n"));
  });

  it("a dry run does not consume the CLOSED notice of an alert a live run announced", async () => {
    const posted: string[] = [];
    await card(40);
    await run(new Date("2026-12-12T20:00:00Z"), slack(posted));
    await card(900);
    await run(new Date("2026-12-12T21:00:00Z"), new LogOutputs(() => {}));
    await run(new Date("2026-12-12T22:00:00Z"), slack(posted));
    assert.equal(posted.filter((t) => /^\*CLOSED\*/.test(t)).length, 1, posted.join("\n---\n"));
    assert.equal((await db.query<{ state: string }>("select state from alert")).rows[0].state, "closed");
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

/** A metered service, a card billed service and an invoice billed service. */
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
    assert.deepEqual(await closedAs(openAlert("spike", "service:railway")), ["closed", TREND_SKIPS_MONTHLY]);
  });

  it("an invoice billed service's open spike with no data in the window closes as trend-skipped", async () => {
    assert.deepEqual(await closedAs(openAlert("spike", "service:vendorx")), ["closed", TREND_SKIPS_MONTHLY]);
  });

  it("a card billed service's open week-over-week alert, with its charge in the window, closes as trend-skipped", async () => {
    await upsertFacts(db, "brex", "card", [charge("railway", "2026-11-14", 1850), charge("railway", "2026-12-14", 1950)], 2, "2026-12-14");
    assert.deepEqual(await closedAs(openAlert("week_over_week", "service:railway")), ["closed", TREND_SKIPS_MONTHLY]);
  });

  it("a card billed service's contributor's open spike, with its charge in the window, closes as trend-skipped", async () => {
    await upsertFacts(db, "brex", "card", [charge("railway", "2026-11-14", 1850), charge("railway", "2026-12-14", 1950)], 2, "2026-12-14");
    const { rows } = await db.query<{ id: number }>("select id from contributor where service_id = 'railway' and kind = 'card'");
    assert.equal(rows.length, 1, "the charge's card contributor is stored");
    assert.deepEqual(await closedAs(openAlert("spike", `contributor:railway:card:${rows[0].id}`)), ["closed", TREND_SKIPS_MONTHLY]);
  });

  it("a metered service's vanished spike is still 'corrected by vendor'", async () => {
    assert.deepEqual(await closedAs(openAlert("spike", "service:ci-runner")), ["closed", "corrected by vendor"]);
  });

  it("a posted trend-skipped alert produces its CLOSED notice with the reason", async () => {
    await markSent(db, await saveAlert(db, openAlert("spike", "service:railway")), 3, "2026-12-14", new Date("2026-12-14T08:05:00Z"));
    const { logs, messages } = await dryRun(db);
    const t = logs.find((l) => l.event === "alert_transition" && l.key === "spike|service:railway|2026-12-14");
    assert.equal(t?.notice, "closed", JSON.stringify(t));
    assert.equal(t?.reason, `closed: ${TREND_SKIPS_MONTHLY}`);
    assert.ok(messages.some((m) => m.startsWith("*CLOSED*") && m.includes(TREND_SKIPS_MONTHLY)), messages.join("\n"));
  });
});
