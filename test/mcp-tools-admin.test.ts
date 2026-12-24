/**
 * The admin-only tools personal_charges and excluded_spend (spec section 8.3) on the real surface: mcpApp (real startWeb,
 * real logins on Postgres 18) and the official SDK client over Streamable HTTP. Rows (spec section 12): "Admin path is
 * gated" (tool half) and "Admin flag is re-checked per call". SYNTHETIC data only.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { PERSONAL_REASON } from "../src/connectors/spend-source/classify.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { upsertFacts, type Db } from "../src/db.ts";
import { ADMIN_NOTICE } from "../src/mcp/redact.ts";
import { excludedSpendTool } from "../src/mcp/tools/excluded-spend.ts";
import { personalChargesTool } from "../src/mcp/tools/personal-charges.ts";
import { subscriptionSpendTool } from "../src/mcp/tools/subscription-spend.ts";
import { isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, REGULAR, sdkClient } from "./mcp-helpers.ts";
import { findSentinels, seedSentinels, sentinel } from "./mcp-sentinels.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

const HOLDER = sentinel("held_charge", "personal_cardholder");

/** A personal-looking charge (held as PERSONAL_REASON, as the card source writes it) with a sentinel cardholder. */
async function seedPersonal(owner: Db, today: string): Promise<void> {
  await owner.query(
    `insert into held_charge (connector, external_id, day, merchant, mcc, card, amount, currency, disposition, reason, card_last4, cardholder, detail)
     values ('cards', 'personal-sentinel', $1, $2, '5912', $3, 42.25, 'USD', 'excluded', $4, $5, $6, $7)`,
    [today, sentinel("held_charge", "personal_merchant"), sentinel("held_charge", "personal_card"), PERSONAL_REASON, "0000", HOLDER, sentinel("held_charge", "personal_detail")],
  );
}

async function app(): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", yaml: DASH_YAML, tools: (config) => [personalChargesTool(config), excludedSpendTool(config)] });
  open.push(a);
  const now = a.base.clock.now;
  const today = isoDay(now);
  // seedDashboard also writes good collector runs, so as_of is set.
  await seedDashboard(a.owner, a.config, today, now);
  await seedSentinels(a.owner, a.config, today, now);
  await seedPersonal(a.owner, today);
  return a;
}

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
const textOf = (r: ToolCallResult) => r.content?.[0]?.text ?? "";

const audits = async (a: McpApp) => (await a.owner.query<{ tool: string; args: Record<string, unknown>; outcome: string; rows: number; admin: boolean }>("select tool, args, outcome, rows, admin from mcp_audit order by id")).rows;
const adminCalls = (a: McpApp) => a.base.logs.filter((l) => l.event === "mcp_admin_call").length;

function assertAdminForm(r: ToolCallResult, name: string): Record<string, unknown> {
  assert.notEqual(r.isError, true, `${name}: ${textOf(r)}`);
  const s = r.structuredContent ?? {};
  for (const k of ["as_of", "fresh", "basis", "truncated"]) assert.ok(Object.hasOwn(s, k), `${name}: ${k} is present`);
  assert.equal(s.basis, "accrued");
  assert.equal(typeof s.fresh, "boolean");
  assert.match(String(s.as_of), / P[SD]T$/);
  assert.ok(textOf(r).startsWith(ADMIN_NOTICE), `${name}: the admin notice comes first`);
  assert.deepEqual(r._meta, { highwater: { sensitivity: "admin" } });
  return s;
}

describe("admin tools", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("Admin path is gated: a regular person's token gets denied_scope from personal_charges and excluded_spend", async () => {
    const a = await app();
    const c = await sdkClient(a, { as: REGULAR });
    for (const name of ["personal_charges", "excluded_spend"]) {
      const r = (await c.client.callTool({ name, arguments: {} })) as ToolCallResult;
      assert.equal(r.isError, true, `${name}: ${textOf(r)}`);
      assert.equal(textOf(r), "denied_scope");
      assert.deepEqual(findSentinels(r), []);
    }
    assert.deepEqual(
      (await audits(a)).map((x) => [x.tool, x.outcome]),
      [
        ["personal_charges", "denied_scope"],
        ["excluded_spend", "denied_scope"],
      ],
    );
    assert.equal(adminCalls(a), 0);
    await c.close();
  });

  test("Admin flag is re-checked per call: removed from authorized_admins → denied_scope, no mcp_admin_call; put back → admin form", async () => {
    const a = await app();
    const c = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const auth = a.config.web.auth;
    assert.ok(auth, "web.auth is configured");

    // 1. The admin form: cardholder and excluded sentinels, with the notice and the sensitivity mark.
    const pc = assertAdminForm((await c.client.callTool({ name: "personal_charges", arguments: {} })) as ToolCallResult, "personal_charges");
    const holders = pc.holders as { holder: string; charges: { cardholder: string; amount: string }[] }[];
    assert.deepEqual(
      holders.map((h) => h.holder),
      [HOLDER],
    );
    assert.equal(holders[0].charges[0].amount, "42.25");
    assert.ok(findSentinels(pc).includes(HOLDER));
    const ex = assertAdminForm((await c.client.callTool({ name: "excluded_spend", arguments: {} })) as ToolCallResult, "excluded_spend");
    const excluded = ex.excluded as { total: string; reasons: { reason: string; items: { name: string }[] }[] };
    assert.ok(findSentinels(excluded).includes(sentinel("held_charge", "reason")), "the held charge's exclusion reason");
    assert.ok(findSentinels(excluded).includes(sentinel("held_charge", "merchant")), "and its merchant");
    assert.ok(
      excluded.reasons.some((r) => r.reason.includes(sentinel("contributor", "pattern"))),
      "the exclusion pattern's line items",
    );
    // The holder filter: the admin result holds the match; the audit keeps only length and HMAC of the filter value.
    const filtered = assertAdminForm((await c.client.callTool({ name: "personal_charges", arguments: { holder: HOLDER.toLowerCase().slice(0, 30) } })) as ToolCallResult, "personal_charges filtered");
    assert.equal((filtered.holders as unknown[]).length, 1);
    const none = assertAdminForm((await c.client.callTool({ name: "personal_charges", arguments: { holder: "nobody-by-this-name" } })) as ToolCallResult, "personal_charges no match");
    assert.deepEqual(none.holders, []);
    assert.equal(adminCalls(a), 4, "each admin call logs mcp_admin_call");

    // 2. Removed from authorized_admins (the token still holds highwater:admin): the next call is denied_scope.
    const before = adminCalls(a);
    auth.authorized_admins = auth.authorized_admins.filter((e) => e !== DEFAULT_ADMIN);
    for (const name of ["personal_charges", "excluded_spend"]) {
      const r = (await c.client.callTool({ name, arguments: {} })) as ToolCallResult;
      assert.deepEqual(findSentinels(r), [], `${name}: no sentinel after removal`);
      assert.equal(r.isError, true, `${name}: ${textOf(r)}`);
      assert.equal(textOf(r), "denied_scope");
    }
    assert.equal(adminCalls(a), before, "no mcp_admin_call after removal");

    // 3. Put back: the admin form again.
    auth.authorized_admins = [...auth.authorized_admins, DEFAULT_ADMIN];
    const again = assertAdminForm((await c.client.callTool({ name: "personal_charges", arguments: {} })) as ToolCallResult, "personal_charges after put back");
    assert.ok(findSentinels(again).includes(HOLDER));
    assert.equal(adminCalls(a), before + 1);

    // Audit and logs hold no sentinel: the holder filter only as { len, hmac }.
    const rows = await audits(a);
    assert.deepEqual(findSentinels(rows), []);
    assert.deepEqual(findSentinels(a.base.logs), []);
    const held = rows.find((x) => x.tool === "personal_charges" && x.args.holder != null);
    assert.ok(held, "a personal_charges audit row with the holder filter");
    assert.deepEqual(Object.keys(held.args.holder as object).sort(), ["hmac", "len"]);
    assert.deepEqual(
      rows.map((x) => [x.tool, x.outcome, x.admin]),
      [
        ["personal_charges", "ok", true],
        ["excluded_spend", "ok", true],
        ["personal_charges", "ok", true],
        ["personal_charges", "ok", true],
        ["personal_charges", "denied_scope", false],
        ["excluded_spend", "denied_scope", false],
        ["personal_charges", "ok", true],
      ],
    );
    await c.close();
  });

  test("An MCP admin read logs mcp_personal and mcp_excluded, never the dashboard's web_personal or web_excluded", async () => {
    const a = await app();
    const c = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    assertAdminForm((await c.client.callTool({ name: "personal_charges", arguments: {} })) as ToolCallResult, "personal_charges");
    assertAdminForm((await c.client.callTool({ name: "excluded_spend", arguments: {} })) as ToolCallResult, "excluded_spend");
    const events = a.base.logs.map((l) => l.event);
    assert.deepEqual(
      events.filter((e) => e === "web_personal" || e === "web_excluded"),
      [],
      "no dashboard page-view events from an MCP call",
    );
    const personal = a.base.logs.filter((l) => l.event === "mcp_personal");
    const excluded = a.base.logs.filter((l) => l.event === "mcp_excluded");
    assert.equal(personal.length, 2, "one mcp_personal per admin read");
    assert.equal(excluded.length, 2, "one mcp_excluded per admin read");
    assert.equal(personal[0].charges, 1, "counts only: the one personal-looking charge");
    assert.equal(personal[0].holders, 1);
    assert.deepEqual(findSentinels(a.base.logs), [], "no cardholder, card or merchant in the logs");
    await c.close();
  });
});

/** DASH_YAML plus an enabled claude-code connector billed to Claude Team's "Extra usage", and Claude Team. */
const CAP_YAML = DASH_YAML.replace(
  "\nservices:\n",
  `
  claude-code:
    type: claude-code
    billed: { service: claude-team, item: Extra usage }
services:
  claude-team: { name: Claude Team, category: cloud, cost_type: card, primary_connector: cards }
`,
);

/** Rows in a list, each nested child list counted as rows too (as service_spend's capItems counts them). */
const counted = (rows: unknown, child: string): number =>
  ((rows ?? []) as Record<string, unknown>[]).reduce((n, r) => n + 1 + ((r[child] ?? []) as unknown[]).length, 0);

describe("admin tools: max_rows counts every row sent", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("max_rows 1: subscription_spend, personal_charges and excluded_spend send at most 1 row in total (children counted), truncated, audit rows = rows sent", async (t) => {
    assert.notEqual(CAP_YAML, DASH_YAML, "the additions went into the config text");
    const a = await mcpApp({
      dbUrl: DB ?? "",
      yaml: CAP_YAML,
      mcp: { max_rows: 1 },
      tools: (config) => [subscriptionSpendTool(config), personalChargesTool(config), excludedSpendTool(config)],
    });
    open.push(a);
    const now = a.base.clock.now;
    const today = isoDay(now);
    await seedDashboard(a.owner, a.config, today, now);
    await seedSentinels(a.owner, a.config, today, now);
    await seedPersonal(a.owner, today);
    // A second personal-looking charge for the same holder: one holder with two charges.
    await a.owner.query(
      `insert into held_charge (connector, external_id, day, merchant, mcc, card, amount, currency, disposition, reason, card_last4, cardholder, detail)
       values ('cards', 'personal-sentinel-2', $1, 'Example Pharmacy', '5912', 'Example card', 7.5, 'USD', 'excluded', $2, '0000', $3, 'second')`,
      [today, PERSONAL_REASON, HOLDER],
    );
    // A seat line item on Claude Team, and two people's Claude Code cost: seat rows and per-person rows.
    const seat: FactInput = { service: "claude-team", date: today, kind: "usage", basis: "charge", path: [{ kind: "seat", id: "team-seats", name: "Team seats" }], list: 250, discount: 0, net: 250, currency: "USD", quantity: null, unit: null };
    await upsertFacts(a.owner, "cards", "card", [seat], 2, today);
    for (const person of ["avery@example.com", "alex@example.com"]) {
      await a.owner.query("insert into reported_usage (connector, day, person, model, metric, type, value) values ('claude-code', $1, $2, 'example-model', 'cost', '', 3.5)", [`${today.slice(0, 7)}-01`, person]);
    }

    const c = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const sent: [string, number][] = [];
    const call = async (name: string) => {
      const r = (await c.client.callTool({ name, arguments: {} })) as ToolCallResult;
      assert.notEqual(r.isError, true, `${name}: ${textOf(r)}`);
      const s = r.structuredContent ?? {};
      truncated.push([name, s.truncated]);
      return s;
    };
    const truncated: [string, unknown][] = [];

    const sub = await call("subscription_spend");
    const people = ((sub.claude_code as Record<string, unknown> | null)?.people ?? []) as unknown[];
    const seats = sub.seat_line_items as unknown[];
    sent.push(["subscription_spend", seats.length + people.length]);
    const pc = await call("personal_charges");
    sent.push(["personal_charges", counted(pc.holders, "charges")]);
    const ex = await call("excluded_spend");
    sent.push(["excluded_spend", counted((ex.excluded as Record<string, unknown> | null)?.reasons, "items")]);

    // Every tool checked before any assertion fails, so a failure names each tool over the cap.
    t.diagnostic(`rows sent ${JSON.stringify(sent)}; truncated ${JSON.stringify(truncated)}; seat line items ${seats.length}, people ${people.length}`);
    assert.deepEqual(
      sent.filter(([, n]) => n > 1),
      [],
      `rows sent per tool (max_rows 1): ${JSON.stringify(sent)}`,
    );
    assert.deepEqual(
      (await audits(a)).map((x) => [x.tool, x.rows]),
      sent,
      "each audit row's rows is what the client got",
    );
    assert.deepEqual(
      truncated.filter(([, v]) => v !== true),
      [],
      "every capped result says truncated",
    );
    await c.close();
  });

  test("max_rows 1: subscription_spend counts its per-model lists (claude_code.models, each person's models) toward the cap", async (t) => {
    const a = await mcpApp({ dbUrl: DB ?? "", yaml: CAP_YAML, mcp: { max_rows: 1 }, tools: (config) => [subscriptionSpendTool(config)] });
    open.push(a);
    const now = a.base.clock.now;
    const today = isoDay(now);
    await seedDashboard(a.owner, a.config, today, now);
    // Two people, each with Claude Code cost on three models: three model rows, two person rows with three each.
    for (const person of ["avery@example.com", "alex@example.com"]) {
      for (const model of ["example-model-a", "example-model-b", "example-model-c"]) {
        await a.owner.query("insert into reported_usage (connector, day, person, model, metric, type, value) values ('claude-code', $1, $2, $3, 'cost', '', 3.5)", [`${today.slice(0, 7)}-01`, person, model]);
      }
    }

    const c = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const r = (await c.client.callTool({ name: "subscription_spend", arguments: {} })) as ToolCallResult;
    assert.notEqual(r.isError, true, textOf(r));
    const s = r.structuredContent ?? {};
    const cc = (s.claude_code ?? {}) as Record<string, unknown>;
    const seats = (s.seat_line_items ?? []) as unknown[];
    const models = (cc.models ?? []) as unknown[];
    const people = (cc.people ?? []) as Record<string, unknown>[];
    const sent = seats.length + models.length + counted(people, "models");
    const audit = (await audits(a)).map((x) => [x.tool, x.rows]);
    t.diagnostic(`rows sent ${sent} (seat line items ${seats.length}, models ${models.length}, people with their models ${counted(people, "models")}); truncated ${String(s.truncated)}; audit ${JSON.stringify(audit)}`);
    assert.ok(sent <= 1, `rows sent (max_rows 1): ${sent}`);
    assert.equal(s.truncated, true, "the capped result says truncated");
    assert.deepEqual(audit, [["subscription_spend", sent]], "the audit row's rows is what the client got");
    await c.close();
  });
});
