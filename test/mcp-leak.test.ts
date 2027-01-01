/**
 * The leak sentinel suite (spec section 12 rows "Admin fields never leak (non-admin path)", "Admin data stays in the admin
 * result", the T3/T4 half of "Admin flag is re-checked per call", and the /mcp half of "Refresh reuse after cleanup"; spec
 * success criterion 2). Everything runs on the real surface: mcpApp (real startWeb, real logins on Postgres 18), the
 * production tool list (toolsFor), the official SDK client over Streamable HTTP, and the real collector housekeeping.
 * Every admin-only column is seeded with a SENTINEL value (test/mcp-sentinels.ts); the search covers every non-admin
 * result, every highwater-web log line, every mcp_* row, the collector's MCP lines, alert.action_by and the dashboard's
 * alerts page. The column guard (test/mcp-inventory.ts) fails when a migration adds an unlisted admin-looking column.
 * SYNTHETIC data only.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { z } from "zod";
import type { SpendConfig } from "../src/config/index.ts";
import { PERSONAL_REASON } from "../src/connectors/spend-source/classify.ts";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { readAlerts, readCards, readCoverage, readPaymentEvents, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { context, DEFAULT_VIEW, v2WindowStart } from "../src/dashboard/v2/model.ts";
import type { Db } from "../src/db.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { mcpHousekeeping } from "../src/mcp/collector.ts";
import { ADMIN_NOTICE } from "../src/mcp/redact.ts";
import { cardTransactionsTool } from "../src/mcp/tools/card-transactions.ts";
import { toolsFor } from "../src/mcp/tools/index.ts";
import { listAlertsTool } from "../src/mcp/tools/list-alerts.ts";
import type { McpTool, Principal, ToolContext } from "../src/mcp/types.ts";
import type { CollectSummary } from "../src/spend/run.ts";
import { arrearsConnectors } from "../src/spend/uncovered.ts";
import { addDays, DAY_MS, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, oauthOnly, rawToken, REGULAR, sdkClient, signInAs } from "./mcp-helpers.ts";
import { allMigrationColumns, GUARD_ALLOWLIST, guardViolations, INVENTORY } from "./mcp-inventory.ts";
import { findSentinels, seedSentinels, sentinel, SENTINEL_PATTERN, SPEND_ALERT_PLAIN } from "./mcp-sentinels.ts";

const DB = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(import.meta.dirname, "..", "migrations");

/** DASH_YAML plus an enabled claude-code connector with a billed line item, Claude Team, the exclusion pattern of the seeded excluded line item, and two budgets. */
const YAML = `${DASH_YAML.replace(
  "\nservices:\n",
  `
  claude-code:
    type: claude-code
    billed: { service: claude-team, item: Extra usage }
services:
  claude-team: { name: Claude Team, category: cloud, cost_type: card, primary_connector: cards }
`,
)}collect:
  exclude_accounts: ["${SENTINEL_PATTERN}"]
budgets:
  - { scope: { service: ci-runner }, monthly: 100 }
  - { scope: { service: build-cache }, monthly: 100000 }
`;

/** A sentinel passed as every free-text argument: it may reach the audit and logs only as { len, hmac }. */
const FREE = sentinel("arg", "free_text");
/** A personal-looking held charge's holder (the personal_charges admin result must carry it). */
const HOLDER = sentinel("held_charge", "personal_cardholder");
/** A per-person Claude Code row (admin subscription_spend only). */
const CC_PERSON = sentinel("reported_usage", "claude_code_person");
const ENVELOPE = ["as_of", "fresh", "basis", "truncated"] as const;
const GOOD: CollectSummary = { good: true, exitCode: 0, sources: [], alerts: { open: 0, notices: 0, failedPosts: 0, unrouted: 0 }, digest: false, notion: "skipped" };
const MCP_TABLES = ["mcp_client", "mcp_auth_code", "mcp_device_code", "mcp_grant", "mcp_token", "mcp_audit", "mcp_action_request"];
/** Who acted, which must never reach alert.action_by or mcp_action_request: emails, names, the client's registered name. */
const IDENTITY = [DEFAULT_ADMIN, REGULAR, "example.com", "Alex", "Avery", "Test bot"];

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
type Client = Awaited<ReturnType<typeof sdkClient>>;
type Input = Record<string, unknown> | ((done: Map<string, ToolCallResult[]>) => Record<string, unknown>);

const textOf = (r: ToolCallResult) => r.content?.[0]?.text ?? "";
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.client.callTool({ name, arguments: args })) as ToolCallResult;

/** The envelope fields a result lacks or has wrong (empty: the envelope is complete). */
function envelopeProblems(s: Record<string, unknown> | undefined): string[] {
  const v = s ?? {};
  const bad: string[] = [];
  if (typeof v.as_of !== "string" || !/ P[SD]T$/.test(v.as_of)) bad.push("as_of");
  if (typeof v.fresh !== "boolean") bad.push("fresh");
  if (v.basis !== "accrued") bad.push("basis");
  if (typeof v.truncated !== "boolean") bad.push("truncated");
  return bad;
}

/** A personal-looking charge (held as PERSONAL_REASON, as the card source writes it) with a sentinel holder, merchant, card and detail. */
async function seedPersonal(owner: Db, today: string): Promise<void> {
  await owner.query(
    `insert into held_charge (connector, external_id, day, merchant, mcc, card, amount, currency, disposition, reason, card_last4, cardholder, detail)
     values ('cards', 'personal-sentinel', $1, $2, '5912', $3, 42.25, 'USD', 'excluded', $4, '0000', $5, $6)`,
    [today, sentinel("held_charge", "personal_merchant"), sentinel("held_charge", "personal_card"), PERSONAL_REASON, HOLDER, sentinel("held_charge", "personal_detail")],
  );
}

interface Seeded {
  a: McpApp;
  today: string;
  m0: string;
  prev: string;
  from: string;
}

/** A seeded app: seedDashboard, every sentinel, a personal charge and a per-person Claude Code row. */
async function seededApp(tools: (config: SpendConfig) => McpTool[], mcp: Record<string, unknown> = {}): Promise<Seeded> {
  const a = await mcpApp({ dbUrl: DB ?? "", yaml: YAML, mcp, tools });
  const now = a.base.clock.now;
  const today = isoDay(now);
  await seedDashboard(a.owner, a.config, today, now);
  await seedSentinels(a.owner, a.config, today, now);
  await seedPersonal(a.owner, today);
  // A second, plain card charge, so the seeded month has more than one counted charge (max_rows 1 must cut it).
  await a.owner.query("insert into card_charge (connector, external_id, service_id, day, amount) values ('cards', 'charge-plain', 'hosting', $1, 12)", [today]);
  await a.owner.query("insert into reported_usage (connector, day, person, model, metric, type, value) values ('claude-code', $1, $2, 'example-model', 'cost', '', 3.5)", [today, CC_PERSON]);
  const m0 = today.slice(0, 7);
  const prev = addDays(`${m0}-01`, -1).slice(0, 7);
  return { a, today, m0, prev, from: `${prev}-01` };
}

/** Every row of every mcp_* table, read as the schema owner (a superset of what any login can read). */
async function mcpRows(owner: Db): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const t of MCP_TABLES) out[t] = (await owner.query(`select * from ${t}`)).rows;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Column guard (no database)
// ---------------------------------------------------------------------------------------------------------------------

describe("column guard over every migration", () => {
  const columns = allMigrationColumns(MIGRATIONS);

  test("red: the inventory without card_charge.card_id fails the guard", () => {
    const missing = INVENTORY.filter((e) => !(e.table === "card_charge" && e.column === "card_id"));
    assert.deepEqual(guardViolations(columns, missing), ["card_charge.card_id"]);
    // And a fifth mcp_*.person column would fail too: the allowlist is exactly four.
    assert.deepEqual(guardViolations([...columns, { table: "mcp_token", column: "person", file: "999_x.sql" }]), ["mcp_token.person"]);
  });

  test("green: every pattern-matching column is listed or allowlisted, and every listed column exists", () => {
    assert.ok(columns.length > 100, `parsed ${columns.length} columns`);
    assert.deepEqual(guardViolations(columns), []);
    const have = new Set(columns.map((c) => `${c.table}.${c.column}`));
    const tables = new Set(columns.map((c) => c.table));
    for (const e of INVENTORY) assert.ok(e.column === "*" ? tables.has(e.table) : have.has(`${e.table}.${e.column}`), `${e.table}.${e.column} exists in a migration`);
    for (const k of GUARD_ALLOWLIST) assert.ok(have.has(k), `${k} exists`);
    assert.equal(GUARD_ALLOWLIST.length, 4);
    // Drift items 2 and 14 are listed.
    for (const k of ["card_charge.card_id", "payment_event.card_last4", "payment_event.cardholder", "held_charge.detail", "held_charge.reason", "held_charge.mcc", "card_charge.item", "payment_event.reason"]) {
      assert.ok(INVENTORY.some((e) => `${e.table}.${e.column}` === k), `${k} in the inventory`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Reds: naive variants built only in this test, so the checks below are shown to catch a leak
// ---------------------------------------------------------------------------------------------------------------------

/** A naive list_alerts: the dashboard's own reads (as v2/index.ts load builds its Ctx), raw AlertRow out, args and results recorded raw. */
function naiveListAlerts(config: SpendConfig): McpTool {
  return {
    name: "naive_list_alerts",
    description: "test-only naive list_alerts",
    scope: "highwater:read",
    adminOnly: false,
    input: { search: z.string().max(200).optional() },
    // A raw-recording audit writer: the free-text argument kept as given.
    audit: { search: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx: ToolContext, input: Record<string, unknown>) {
      const today = isoDay(ctx.now);
      const ro = ctx.readDb;
      const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
        readSpend(ro, v2WindowStart(today, undefined, 1), arrearsConnectors(config)),
        readAlerts(ro, addDays(today, -RECENT_DAYS)),
        readPaymentEvents(ro, new Date(ctx.now.getTime() - RECENT_DAYS * DAY_MS)),
        readCards(ro),
        readRuns(ro),
        readCoverage(ro),
        readServiceProfiles(ro),
      ]);
      const c = context(config, { read, alerts, events, cards, fresh: sourceFreshness(config, runs, ctx.now), coverage, profiles }, ctx.now, null, DEFAULT_VIEW);
      const rows = c.alerts.slice(0, ctx.config.web.mcp.max_rows);
      // A raw-recording logger: arguments and the result itself.
      ctx.log({ event: "naive_list_alerts", args: input, result: rows });
      return { rows: rows.length, truncated: false, data: { alerts: rows }, admin: false };
    },
  };
}

/** A variant of a tool with an admin form that gates on the token's scope instead of the effective admin flag. */
function scopeGated(t: McpTool): McpTool {
  return { ...t, run: (ctx, input) => t.run({ ...ctx, principal: { ...ctx.principal, admin: ctx.principal.scopes.includes("highwater:admin") } }, input) };
}

describe("reds: naive list_alerts, raw audit and logger, envelope-less wrapper, scope-gated admin forms", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let s: Seeded;
  const clients: Client[] = [];
  before(async () => {
    s = await seededApp((config) => [naiveListAlerts(config), scopeGated(listAlertsTool(config)), scopeGated(cardTransactionsTool(config))]);
  });
  after(async () => {
    for (const c of clients.splice(0)) await c.close();
    await s?.a.close();
  });

  test("red: naive list_alerts with a raw audit and logger leaks sentinels into the result, the log lines and mcp_audit", async (t) => {
    const reg = await sdkClient(s.a, { as: REGULAR });
    clients.push(reg);
    const r = await call(reg, "naive_list_alerts", { search: FREE });
    assert.notEqual(r.isError, true, textOf(r));
    const inResult = findSentinels(r);
    const inLogs = findSentinels(s.a.base.logs);
    const inAudit = findSentinels(await mcpRows(s.a.owner));
    t.diagnostic(`naive: result ${inResult.length}, logs ${inLogs.length}, mcp_* rows ${inAudit.length} sentinel hits`);
    assert.ok(inResult.length > 0, "the naive result holds sentinels");
    assert.ok(inLogs.length > 0, "the raw logger holds sentinels");
    assert.ok(inAudit.length > 0, "the raw audit row holds the free-text sentinel");
  });

  test("red: an envelope-less wrapper (the tool's own data, without the server envelope) lacks every envelope field", async (t) => {
    const principal: Principal = { person: REGULAR, clientId: "test", grantId: 0, scopes: ["highwater:read"], admin: false, operate: false };
    const ctx: ToolContext = { principal, now: s.a.base.clock.now, config: s.a.config, readDb: s.a.base.ro, mcpDb: s.a.base.mcp, log: () => {} };
    const raw = await listAlertsTool(s.a.config).run(ctx, {});
    const missing = envelopeProblems(raw.data);
    t.diagnostic(`envelope-less wrapper: missing ${missing.join(", ")}`);
    assert.deepEqual(missing, [...ENVELOPE]);
  });

  test("red: scope-gated admin forms of list_alerts and card_transactions still return sentinels after the person leaves authorized_admins", async (t) => {
    const adm = await sdkClient(s.a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    clients.push(adm);
    const auth = s.a.config.web.auth;
    assert.ok(auth);
    const admins = auth.authorized_admins;
    auth.authorized_admins = [];
    try {
      const alerts = await call(adm, "list_alerts");
      const cards = await call(adm, "card_transactions", { from: s.from, to: s.today, include: ["card", "holder", "excluded", "unclassified"], merchant: sentinel("held_charge", "merchant") });
      t.diagnostic(`scope-gated after removal: list_alerts ${findSentinels(alerts).length}, card_transactions ${findSentinels(cards).length} sentinel hits`);
      assert.ok(findSentinels(alerts).length > 0, "list_alerts still in the admin form");
      assert.ok(findSentinels(cards).length > 0, "card_transactions still in the admin form");
    } finally {
      auth.authorized_admins = admins;
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Green: the production tool list (toolsFor) and the real audit
// ---------------------------------------------------------------------------------------------------------------------

describe("green: the 13 production tools leak nothing on any non-admin path", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let s: Seeded;
  let reg: Client;
  let adm: Client;
  let spendAlertId = 0;
  const nonAdmin = new Map<string, ToolCallResult[]>();
  const clients: Client[] = [];

  before(async () => {
    s = await seededApp(toolsFor);
    reg = await sdkClient(s.a, { as: REGULAR });
    adm = await sdkClient(s.a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin", "highwater:operate"] });
    clients.push(reg, adm);
  });
  after(async () => {
    for (const c of clients.splice(0)) await c.close();
    await s?.a.close();
  });

  /** The input matrix per tool: default month, previous month, span 3, from, each state, a sentinel as every free-text argument. */
  const matrix = (admin: boolean): Record<string, Input[]> => ({
    spend_summary: [{}, { month: s.m0 }, { month: s.prev }],
    forecast: [{}, { month: s.m0 }, { month: s.prev }],
    budget_status: [{}, { month: s.m0 }, { month: s.prev }],
    service_spend: [{ service: "ci-runner" }, { service: "CI runner", month: s.prev }, { service: "hosting", span: 3 }, { service: "ci-runner", from: s.prev }, { service: FREE }],
    subscription_spend: [{}, { month: s.prev }],
    list_alerts: [{}, { state: "open" }, { state: "acknowledged" }, { state: "closed" }, { level_min: 2 }, { since: addDays(s.today, -3) }],
    data_freshness: [{}],
    card_transactions: [
      { from: s.from, to: s.today },
      { from: s.from, to: s.today, service: "hosting" },
      { from: s.from, to: s.today, service: FREE },
      { from: s.from, to: s.today, include: ["card", "holder", "excluded", "unclassified"], merchant: FREE },
      { from: s.from, to: s.today, amount_min: 1, amount_max: 100000 },
    ],
    personal_charges: [{}, { month: s.prev }, { holder: FREE }],
    excluded_spend: [{}, { month: s.prev }],
    request_collect: [{}, { connector: "ci" }],
    acknowledge_alert: [{ alert_id: admin ? spendAlertId : 1 }],
    action_status: [
      admin
        ? (done: Map<string, ToolCallResult[]>) => ({ id: Number(done.get("request_collect")?.[0]?.structuredContent?.id ?? 1) })
        : { id: 1 },
    ],
  });

  async function runMatrix(c: Client, admin: boolean, into: Map<string, ToolCallResult[]>): Promise<number> {
    const m = matrix(admin);
    assert.deepEqual(Object.keys(m).sort(), toolsFor(s.a.config).map((t) => t.name).sort(), "the matrix covers exactly the production tool list");
    let n = 0;
    for (const [name, inputs] of Object.entries(m)) {
      const got: ToolCallResult[] = [];
      into.set(name, got);
      for (const input of inputs) {
        got.push(await call(c, name, typeof input === "function" ? input(into) : input));
        n++;
      }
    }
    return n;
  }

  test("non-admin token: every tool × the input matrix holds no sentinel; every success has the envelope; admin-only and operate tools are refused", async (t) => {
    const n = await runMatrix(reg, false, nonAdmin);
    let ok = 0;
    for (const [name, results] of nonAdmin) {
      const tool = toolsFor(s.a.config).find((x) => x.name === name);
      assert.ok(tool);
      for (const r of results) {
        assert.deepEqual(findSentinels(r), [], `${name}: no sentinel in a non-admin result`);
        assert.equal(r._meta, undefined, `${name}: no sensitivity mark`);
        assert.ok(!textOf(r).startsWith(ADMIN_NOTICE), `${name}: no admin notice`);
        if (r.isError !== true) {
          ok++;
          assert.deepEqual(envelopeProblems(r.structuredContent), [], `${name}: envelope`);
        }
      }
      const refused = tool.adminOnly || tool.scope === "highwater:operate";
      if (refused) for (const r of results) assert.equal(r.isError, true, `${name}: refused to a regular person`);
      else assert.ok(results.some((r) => r.isError !== true), `${name}: at least one success`);
    }
    const open = nonAdmin.get("list_alerts")?.[0]?.structuredContent?.spend as { id: number; scopeLabel: string }[];
    spendAlertId = Number(open.find((x) => x.scopeLabel === SPEND_ALERT_PLAIN.scopeLabel)?.id);
    assert.ok(spendAlertId > 0, "the seeded spend alert's id");
    t.diagnostic(`non-admin: ${n} calls over ${nonAdmin.size} tools, ${ok} successes, 0 sentinel hits`);
  });

  test("admin token: every successful result of every tool has the envelope", async (t) => {
    const admin = new Map<string, ToolCallResult[]>();
    const n = await runMatrix(adm, true, admin);
    let ok = 0;
    for (const [name, results] of admin) {
      assert.ok(results.some((r) => r.isError !== true), `${name}: at least one success for the admin (${results.map(textOf).join(" | ")})`);
      for (const r of results) {
        if (r.isError === true) continue;
        ok++;
        assert.deepEqual(envelopeProblems(r.structuredContent), [], `${name}: envelope`);
      }
    }
    t.diagnostic(`admin: ${n} calls over ${admin.size} tools, ${ok} successes with the envelope`);
  });

  test("admin data stays in the admin result: sentinels, notice and sensitivity mark there; each call logs mcp_admin_call", async () => {
    const before = s.a.base.logs.filter((l) => l.event === "mcp_admin_call").length;
    const pc = await call(adm, "personal_charges", { holder: HOLDER });
    const cards = await call(adm, "card_transactions", { from: s.from, to: s.today, include: ["card", "holder", "excluded", "unclassified"], merchant: sentinel("held_charge", "merchant") });
    const alerts = await call(adm, "list_alerts");
    for (const [name, r, want] of [
      ["personal_charges", pc, HOLDER],
      ["card_transactions", cards, sentinel("held_charge", "merchant")],
      ["list_alerts", alerts, sentinel("alert", "unseen_cardLast4")],
    ] as const) {
      assert.notEqual(r.isError, true, `${name}: ${textOf(r)}`);
      assert.ok(findSentinels(r).includes(want), `${name}: the admin result holds ${want}`);
      assert.ok(textOf(r).startsWith(ADMIN_NOTICE), `${name}: the admin notice first`);
      assert.deepEqual(r._meta, { highwater: { sensitivity: "admin" } });
    }
    assert.equal(s.a.base.logs.filter((l) => l.event === "mcp_admin_call").length - before, 3, "one mcp_admin_call per admin call");
    const audit = (await s.a.owner.query<{ tool: string; args: Record<string, unknown> }>("select tool, args from mcp_audit where tool in ('personal_charges', 'card_transactions') and admin order by id desc limit 2")).rows;
    for (const row of audit) {
      const filter = row.tool === "personal_charges" ? row.args.holder : row.args.merchant;
      assert.deepEqual(Object.keys(filter as object).sort(), ["hmac", "len"], `${row.tool}: the filter only as length and HMAC`);
    }
  });

  test("admin form falls back after admin removal (list_alerts, card_transactions), and comes back when the person is put back", async () => {
    const adminCalls = () => s.a.base.logs.filter((l) => l.event === "mcp_admin_call").length;
    const cardArgs = { from: s.from, to: s.today, include: ["card", "holder", "excluded", "unclassified"], merchant: sentinel("held_charge", "merchant") };
    const lastAudit = async (tool: string) => (await s.a.owner.query<{ admin: boolean }>("select admin from mcp_audit where tool = $1 order by id desc limit 1", [tool])).rows[0]?.admin;
    const isAdminForm = (r: ToolCallResult) => findSentinels(r).length > 0 && textOf(r).startsWith(ADMIN_NOTICE) && r._meta != null;

    let n0 = adminCalls();
    assert.ok(isAdminForm(await call(adm, "list_alerts")));
    assert.ok(isAdminForm(await call(adm, "card_transactions", cardArgs)));
    assert.equal(adminCalls() - n0, 2);

    const auth = s.a.config.web.auth;
    assert.ok(auth);
    const admins = auth.authorized_admins;
    auth.authorized_admins = admins.filter((x) => x !== DEFAULT_ADMIN);
    try {
      n0 = adminCalls();
      for (const [tool, args] of [["list_alerts", {}], ["card_transactions", cardArgs]] as const) {
        const r = await call(adm, tool, args);
        assert.notEqual(r.isError, true, `${tool}: ${textOf(r)}`);
        assert.deepEqual(findSentinels(r), [], `${tool}: no sentinel after removal`);
        assert.ok(!textOf(r).startsWith(ADMIN_NOTICE), `${tool}: no admin notice`);
        assert.equal(r._meta, undefined, `${tool}: no sensitivity mark`);
        assert.equal(await lastAudit(tool), false, `${tool}: mcp_audit.admin = false`);
      }
      assert.equal(adminCalls() - n0, 0, "no mcp_admin_call while not an admin");
    } finally {
      auth.authorized_admins = admins;
    }
    n0 = adminCalls();
    assert.ok(isAdminForm(await call(adm, "list_alerts")), "list_alerts admin form again");
    assert.ok(isAdminForm(await call(adm, "card_transactions", cardArgs)), "card_transactions admin form again");
    assert.equal(adminCalls() - n0, 2);
  });

  test("operate acknowledge + collector housekeeping: alert.action_by is exactly 'MCP grant <id>'; collector MCP lines, action rows and the dashboard alerts page hold no sentinel or identity", async (t) => {
    // The dashboard's own payment-health section shows some payment_event and card values to every viewer (pre-existing,
    // no MCP code involved): the page before the acknowledgement is applied is the baseline the MCP must not add to.
    const cookie = await signInAs(s.a, REGULAR);
    const alertsPage = async () => {
      const r = await fetch(`${s.a.url}/alerts?state=acknowledged`, { headers: { cookie } });
      assert.equal(r.status, 200);
      return r.text();
    };
    const baseline = new Set(findSentinels(await alertsPage()));

    const clog: Record<string, unknown>[] = [];
    await mcpHousekeeping({ config: s.a.config, db: s.a.owner, env: {}, now: s.a.base.clock.now, log: (m) => clog.push(m), collect: async () => GOOD });
    const mcpLines = clog.filter((l) => String(l.event).startsWith("mcp_"));
    const events = new Set(mcpLines.map((l) => String(l.event)));
    assert.ok(events.has("mcp_action_applied") && events.has("mcp_daily"), `collector MCP lines: ${[...events].join(", ")}`);
    assert.deepEqual(findSentinels(mcpLines), [], "collector MCP lines hold no sentinel");

    const req = (await s.a.owner.query<{ grant_id: string; state: string }>("select grant_id, state from mcp_action_request where action = 'acknowledge' and alert_id = $1", [spendAlertId])).rows;
    assert.equal(req.length, 1);
    assert.equal(req[0].state, "done");
    const ackAudit = (await s.a.owner.query<{ grant_id: string }>("select grant_id from mcp_audit where tool = 'acknowledge_alert' and outcome = 'ok'")).rows;
    assert.deepEqual(ackAudit.map((x) => x.grant_id), [req[0].grant_id], "the audit names the same grant");
    const label = `MCP grant ${req[0].grant_id}`;
    const alert = (await s.a.base.ro.query<{ action_by: string; state: string }>("select action_by, state from alert where id = $1", [spendAlertId])).rows[0];
    assert.equal(alert.state, "acknowledged");
    assert.equal(alert.action_by, label, "action_by is exactly the fixed label (read as highwater_ro)");

    const actionRows = (await s.a.owner.query("select * from mcp_action_request")).rows;
    for (const who of IDENTITY) {
      assert.ok(!alert.action_by.includes(who), `action_by holds no ${who}`);
      assert.ok(!JSON.stringify(actionRows).includes(who), `mcp_action_request holds no ${who}`);
    }
    assert.deepEqual(findSentinels(actionRows), []);

    const html = await alertsPage();
    assert.ok(html.includes(label), "the acknowledged alert shows the fixed label");
    const added = findSentinels(html).filter((x) => !baseline.has(x));
    assert.deepEqual(added, [], "the acknowledgement adds no sentinel to the non-admin dashboard alerts page");
    const row = html.slice(Math.max(0, html.indexOf(label) - 2000), html.indexOf(label) + 200);
    assert.deepEqual(findSentinels(row), [], "the acknowledged alert's row holds no sentinel");
    // The actor (the admin) and the client name never show; the viewer's own email is in the page header by design.
    for (const who of [DEFAULT_ADMIN, "Test bot"]) assert.ok(!html.includes(who), `the alerts page holds no ${who}`);
    t.diagnostic(`collector: ${mcpLines.length} MCP lines (${[...events].join(", ")}), 0 sentinel hits; action_by = fixed label; alerts page: 0 added (pre-existing dashboard hits ${baseline.size})`);
  });

  test("storage and logs after every call: no sentinel in any mcp_* row or any highwater-web log line; free text only as { len, hmac }", async (t) => {
    const rows = await mcpRows(s.a.owner);
    assert.deepEqual(findSentinels(rows), [], "no sentinel in any mcp_* row");
    assert.deepEqual(findSentinels(s.a.base.logs), [], "no sentinel in any highwater-web log line");
    assert.ok(!JSON.stringify(s.a.base.logs).includes(FREE.slice(9)), "the free-text value is in no log line, not even in part");
    const audit = rows.mcp_audit as { tool: string; args: Record<string, unknown> }[];
    const text = audit.flatMap((r) => ["service", "merchant", "holder"].filter((k) => r.args[k] != null).map((k) => ({ tool: r.tool, k, v: r.args[k] })));
    assert.ok(text.length >= 6, `free-text audit args: ${text.length}`);
    for (const x of text) assert.deepEqual(Object.keys(x.v as object).sort(), ["hmac", "len"], `${x.tool}.${x.k} as { len, hmac }`);
    for (const l of s.a.base.logs.filter((x) => x.event === "mcp_call")) assert.ok(l.args == null || Array.isArray(l.args), "mcp_call carries argument names only");
    t.diagnostic(`searched ${Object.values(rows).reduce((n, r) => n + r.length, 0)} mcp_* rows and ${s.a.base.logs.length} log lines: 0 sentinel hits`);
  });

  test("refresh reuse after cleanup: replaying the used refresh token revokes the grant and the new chain's next /mcp call is 401 revoked", async () => {
    const a = s.a;
    const got = await oauthOnly(a, { as: REGULAR });
    const r1 = String(got.tokens.refresh_token);
    const refresh = (rt: string) => rawToken(a, { grant_type: "refresh_token", refresh_token: rt, client_id: got.clientId, resource: `${a.publicUrl}/mcp` });
    const mcpCall = (token: string) =>
      fetch(`${a.url}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    a.base.clock.advance(60_000);
    const second = await refresh(r1);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const a2 = String(second.body.access_token);
    assert.notEqual((await mcpCall(a2)).status, 401, "the new chain works before the replay");
    a.base.clock.advance(60_000);
    await mcpHousekeeping({ config: a.config, db: a.owner, env: {}, now: a.base.clock.now, log: () => {}, collect: async () => GOOD });
    const kept = await a.owner.query("select 1 from mcp_token t join mcp_grant g on g.id = t.grant_id where g.client_id = $1 and t.kind = 'refresh' and t.used_at is not null", [got.clientId]);
    assert.equal(kept.rows.length, 1, "cleanup keeps the used refresh token");
    const replay = await refresh(r1);
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");
    assert.ok(a.base.logs.some((l) => l.event === "mcp_refresh_reuse"), "mcp_refresh_reuse logged");
    const g = (await a.owner.query<{ revoked_reason: string | null }>("select revoked_reason from mcp_grant where client_id = $1", [got.clientId])).rows;
    assert.deepEqual(g.map((x) => x.revoked_reason), ["refresh_reuse"]);
    const next = await mcpCall(a2);
    assert.equal(next.status, 401);
    assert.equal(a.base.logs.filter((l) => l.event === "mcp_auth_failed").at(-1)?.reason, "revoked");
  });
});

describe("green: max_rows 1 cuts every list tool's result for the seeded month", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let s: Seeded;
  let reg: Client;
  before(async () => {
    s = await seededApp(toolsFor, { max_rows: 1 });
    reg = await sdkClient(s.a, { as: REGULAR });
  });
  after(async () => {
    await reg?.close();
    await s?.a.close();
  });

  test("each list tool: truncated = true and at most 1 row in every list", async (t) => {
    const lists: [string, Record<string, unknown>][] = [
      ["spend_summary", {}],
      ["forecast", {}],
      ["budget_status", {}],
      ["list_alerts", {}],
      ["data_freshness", {}],
      ["card_transactions", { from: s.from, to: s.today }],
    ];
    for (const [name, args] of lists) {
      const r = await call(reg, name, args);
      assert.notEqual(r.isError, true, `${name}: ${textOf(r)}`);
      const sc = r.structuredContent ?? {};
      assert.deepEqual(envelopeProblems(sc), [], `${name}: envelope`);
      assert.equal(sc.truncated, true, `${name}: truncated`);
      const arrays = Object.values(sc).filter(Array.isArray);
      assert.ok(arrays.length > 0, `${name}: has a list`);
      assert.ok(arrays.reduce((n, x) => n + x.length, 0) <= 1, `${name}: at most 1 row (${JSON.stringify(arrays.map((x) => x.length))})`);
      assert.deepEqual(findSentinels(r), []);
    }
    t.diagnostic(`max_rows 1: ${lists.length} list tools truncated with at most 1 row`);
  });
});
