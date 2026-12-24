/**
 * list_alerts (both forms) and data_freshness on the real surface: real Postgres 18 with the real logins, the real
 * startWeb with MCP wiring (test/mcp-app.ts) and the official SDK client over Streamable HTTP. Spec section 12 rows:
 * "Read tools return data" for these two (values equal alertsV2(c, tab, false) and sourceFreshness from the dashboard's
 * own reads, through the allowlists) and the non-admin half of "Admin path is gated" for list_alerts (a token without
 * the effective admin flag gets the non-admin form and no sentinel, even when it holds highwater:admin).
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { readAlerts, readCards, readCoverage, readPaymentEvents, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { alertsV2, context, DEFAULT_VIEW, v2WindowStart, type AlertTab, type Ctx } from "../src/dashboard/v2/model.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { ADMIN_NOTICE, alertSpend, alertUnseen, freshness } from "../src/mcp/redact.ts";
import { dataFreshnessTool } from "../src/mcp/tools/data-freshness.ts";
import { listAlertsTool } from "../src/mcp/tools/list-alerts.ts";
import { arrearsConnectors } from "../src/spend/uncovered.ts";
import { addDays, DAY_MS, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, REGULAR, sdkClient } from "./mcp-helpers.ts";
import { findSentinels, seedSentinels, sentinel, UNSEEN_PLAIN } from "./mcp-sentinels.ts";

const DB = process.env.TEST_DATABASE_URL;

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
type Client = Awaited<ReturnType<typeof sdkClient>>;

/** A value as it comes back over JSON. */
const wire = <T>(v: T): unknown => JSON.parse(JSON.stringify(v));

describe("list_alerts and data_freshness over /mcp", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let a: McpApp;
  let now: Date;
  let dash: Ctx;
  const clients: Client[] = [];

  before(async () => {
    a = await mcpApp({ dbUrl: DB ?? "", yaml: DASH_YAML, tools: (config) => [listAlertsTool(config), dataFreshnessTool(config)] });
    now = a.base.clock.now;
    const today = isoDay(now);
    await seedDashboard(a.owner, a.config, today, now);
    await seedSentinels(a.owner, a.config, today, now);
    // The dashboard's own Ctx for the same clock, read as highwater_ro the way v2/index.ts load does.
    const ro = a.base.ro;
    const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
      readSpend(ro, v2WindowStart(today, undefined, 1), arrearsConnectors(a.config)),
      readAlerts(ro, addDays(today, -RECENT_DAYS)),
      readPaymentEvents(ro, new Date(now.getTime() - RECENT_DAYS * DAY_MS)),
      readCards(ro),
      readRuns(ro),
      readCoverage(ro),
      readServiceProfiles(ro),
    ]);
    dash = context(a.config, { read, alerts, events, cards, fresh: sourceFreshness(a.config, runs, now), coverage, profiles }, now, null, DEFAULT_VIEW);
  });
  after(async () => {
    for (const c of clients.splice(0)) await c.close();
    await a?.close();
  });

  const client = async (as: string, scopes: string[]) => {
    const c = await sdkClient(a, { as, scopes });
    clients.push(c);
    return c;
  };
  const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.client.callTool({ name, arguments: args })) as ToolCallResult;

  /** The non-admin lists the dashboard model gives for a tab, through the allowlists. */
  const expected = (tab: AlertTab) => {
    const m = alertsV2(dash, tab, false);
    return wire({ state: tab, spend: m.rows.map(alertSpend), unseen: m.unseen.filter((u) => u.row.state === tab).map((u) => alertUnseen(u, "read")) });
  };
  const lists = (r: ToolCallResult) => {
    const s = r.structuredContent ?? {};
    return { state: s.state, spend: s.spend, unseen: s.unseen };
  };
  const assertEnvelope = (r: ToolCallResult) => {
    const s = r.structuredContent ?? {};
    assert.equal(r.isError, undefined, `not an error: ${r.content?.[0]?.text}`);
    assert.equal(typeof s.as_of, "string", "as_of from the seeded good run");
    assert.match(String(s.as_of), /P[SD]T/);
    assert.equal(typeof s.fresh, "boolean");
    assert.equal(s.truncated, false);
    assert.equal(s.basis, "accrued");
  };

  test("tools/list advertises both tools as read-only", async () => {
    const c = await client(REGULAR, ["highwater:read"]);
    const names = (await c.client.listTools()).tools.filter((t) => t.name === "list_alerts" || t.name === "data_freshness");
    assert.deepEqual(names.map((t) => t.name).sort(), ["data_freshness", "list_alerts"]);
    for (const t of names) assert.equal(t.annotations?.readOnlyHint, true);
  });

  test("list_alerts: each state equals alertsV2(c, tab, false) from the dashboard's reads, allowlisted, with no sentinel", async () => {
    const c = await client(REGULAR, ["highwater:read"]);
    for (const tab of ["open", "acknowledged", "closed"] as const) {
      const r = await call(c, "list_alerts", { state: tab });
      assertEnvelope(r);
      assert.deepEqual(lists(r), expected(tab), tab);
      assert.deepEqual(findSentinels(r), [], `${tab}: no admin-only value`);
      assert.equal(r._meta, undefined);
    }
    const open = await call(c, "list_alerts");
    assert.deepEqual(lists(open), expected("open"), "state defaults to open");
    const spend = open.structuredContent?.spend as Record<string, unknown>[];
    const unseen = open.structuredContent?.unseen as Record<string, unknown>[];
    assert.ok(spend.length >= 2, "the seed has open spend alerts");
    assert.equal(unseen.length, 1, "the seeded unseen-account alert");
    assert.equal(unseen[0].vendor, UNSEEN_PLAIN.vendor);
    assert.equal(unseen[0].card, undefined, "no card key in the non-admin form");
    assert.deepEqual(Object.keys(unseen[0].row as object).sort(), ["actionOn", "closedOn", "openedOn", "state"]);
    const closed = await call(c, "list_alerts", { state: "closed" });
    assert.deepEqual(closed.structuredContent?.unseen, [], "closed: empty unseen list");
    assert.ok((closed.structuredContent?.spend as unknown[]).length >= 1, "closed spend alerts");
  });

  test("list_alerts: level_min and since filter both lists", async () => {
    const c = await client(REGULAR, ["highwater:read"]);
    const all = expected("open") as { spend: { level: number; openedOn: string }[]; unseen: { level: number; openedOn: string }[] };
    const crit = await call(c, "list_alerts", { level_min: 3 });
    assertEnvelope(crit);
    assert.deepEqual(crit.structuredContent?.spend, all.spend.filter((x) => x.level >= 3));
    assert.deepEqual(crit.structuredContent?.unseen, all.unseen.filter((x) => x.level >= 3));
    assert.ok((crit.structuredContent?.spend as unknown[]).length >= 1);
    const since = addDays(isoDay(now), -3);
    const recent = await call(c, "list_alerts", { since });
    assert.deepEqual(recent.structuredContent?.spend, all.spend.filter((x) => x.openedOn >= since));
    assert.deepEqual(recent.structuredContent?.unseen, all.unseen.filter((x) => x.openedOn >= since));
    const bad = await call(c, "list_alerts", { since: "yesterday" });
    assert.equal(bad.isError, true, "a non-day since is bad input");
  });

  test("list_alerts admin form: only with the effective admin flag; a token without it gets the non-admin form and no sentinel", async () => {
    const admin = await client(DEFAULT_ADMIN, ["highwater:read", "highwater:admin"]);
    const r = await call(admin, "list_alerts");
    assertEnvelope(r);
    assert.deepEqual(r._meta, { highwater: { sensitivity: "admin" } });
    assert.ok(r.content?.[0]?.text?.startsWith(ADMIN_NOTICE), "admin notice first");
    const unseen = r.structuredContent?.unseen as Record<string, unknown>[];
    assert.equal(unseen.length, 1);
    assert.match(String(unseen[0].card), new RegExp(sentinel("alert", "unseen_cardLast4")), "the admin form carries the card");
    assert.deepEqual(r.structuredContent?.spend, (expected("open") as { spend: unknown }).spend, "spend lists are the same in both forms");

    // An admin's read-only token: the non-admin form.
    const readOnly = await client(DEFAULT_ADMIN, ["highwater:read"]);
    const ro = await call(readOnly, "list_alerts");
    assert.deepEqual(lists(ro), expected("open"));
    assert.deepEqual(findSentinels(ro), []);
    assert.equal(ro._meta, undefined);

    // A regular person asking for highwater:admin never gets such a token (S08 refuses the scope at authorize).
    await assert.rejects(client(REGULAR, ["highwater:read", "highwater:admin"]), /invalid_scope/);

    // The admin token's person leaves authorized_admins: the same token gets the non-admin form at its next call.
    const auth = a.config.web.auth;
    assert.ok(auth);
    const admins = auth.authorized_admins;
    auth.authorized_admins = [];
    try {
      const demoted = await call(admin, "list_alerts");
      assertEnvelope(demoted);
      assert.deepEqual(lists(demoted), expected("open"));
      assert.deepEqual(findSentinels(demoted), [], "no sentinel after demotion");
      assert.equal(demoted._meta, undefined);
      assert.ok(!demoted.content?.[0]?.text?.startsWith(ADMIN_NOTICE));
    } finally {
      auth.authorized_admins = admins;
    }
  });

  test("data_freshness: sourceFreshness through the allowlist, never lastError", async () => {
    const c = await client(REGULAR, ["highwater:read"]);
    const r = await call(c, "data_freshness");
    assertEnvelope(r);
    const runs = await readRuns(a.base.ro);
    const want = sourceFreshness(a.config, runs, now).map((s) => freshness(s, a.config.org.time_zone));
    assert.ok(want.length >= 3, "the seed has sources");
    assert.deepEqual(r.structuredContent?.sources, wire(want));
    const text = JSON.stringify(r);
    assert.ok(!text.includes("HTTP 503"), "the seeded run error never comes out");
    assert.ok(!text.includes("lastError"));
    for (const s of r.structuredContent?.sources as Record<string, unknown>[]) assert.deepEqual(Object.keys(s).sort(), ["hoursAgo", "id", "lastAttemptAt", "newestDay", "ok", "okAt", "type"]);
  });
});
