/**
 * The operate tools (spec section 8.4) on the real surface: real Postgres 18 with the real logins, the real startWeb
 * with MCP wiring (test/mcp-app.ts), the official SDK client over Streamable HTTP, then the collector's
 * mcpHousekeeping (schema owner) applying the queued requests. Spec section 12 row "Operate actions", plus the operate
 * half of "Admin flag is re-checked per call".
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { SpendConfig } from "../src/config/index.ts";
import { mcpHousekeeping } from "../src/mcp/collector.ts";
import { acknowledgeAlertTool } from "../src/mcp/tools/acknowledge-alert.ts";
import { actionStatusTool } from "../src/mcp/tools/action-status.ts";
import { requestCollectTool } from "../src/mcp/tools/request-collect.ts";
import type { McpTool } from "../src/mcp/types.ts";
import type { CollectSummary } from "../src/spend/run.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, sdkClient } from "./mcp-helpers.ts";
import { FIXTURE } from "./web-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

/** The fixture's three enabled connectors (openai, openrouter, ci) plus one disabled connector. */
const YAML = FIXTURE.replace("\ncontributors:", "\n  spare:\n    type: openrouter\n    enabled: false\ncontributors:");

/** The dashboard config plus an enabled push-only connector (claude-code: received, never read by collect). */
const CC_YAML = DASH_YAML.replace(
  "\nservices:\n",
  "\n  claude-code:\n    type: claude-code\n    billed: { service: claude-team, item: Extra usage }\nservices:\n  claude-team: { name: Claude Team, category: cloud, cost_type: card, primary_connector: cards }\n",
);

const TOOLS = (config: SpendConfig): McpTool[] => [requestCollectTool(config), acknowledgeAlertTool(config), actionStatusTool(config)];

const GOOD: CollectSummary = { good: true, exitCode: 0, sources: [], alerts: { open: 0, notices: 0, failedPosts: 0, unrouted: 0 }, digest: false, notion: "skipped" };

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const textOf = (r: ToolCallResult) => r.content?.[0]?.text ?? "";

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

function assertEnvelope(r: ToolCallResult): Record<string, unknown> {
  assert.notEqual(r.isError, true, `tool call failed: ${textOf(r)}`);
  const s = r.structuredContent ?? {};
  for (const k of ["as_of", "fresh", "basis", "truncated"]) assert.ok(k in s, `envelope field ${k} present`);
  assert.equal(s.basis, "accrued");
  assert.equal(s.truncated, false);
  return s;
}

describe("MCP operate tools (real Postgres 18, SDK client, collector housekeeping)", { skip: !DB ? "TEST_DATABASE_URL not set" : false }, () => {
  test("Operate actions: queue, dedupe, bad connector, collector applies, action_status, operate flag re-checked", async () => {
    const app = await mcpApp({ dbUrl: DB ?? "", yaml: YAML, tools: TOOLS });
    open.push(app);
    const enabled = app.config.connectors.filter((k) => k.enabled).map((k) => k.id);
    assert.ok(enabled.length >= 2, "the test config has at least two enabled connectors");
    assert.ok(
      app.config.connectors.some((k) => k.id === "spare" && !k.enabled),
      "the test config has a disabled connector",
    );

    const alert = await app.owner.query<{ id: string }>(
      `insert into alert (alert_key, check_name, scope_key, scope_label, level, peak_level, state, opened_on, last_flagged_on, evidence)
       values ('spike:svc', 'spike', 'svc', 'Service', 2, 2, 'open', '2026-12-01', '2026-12-01', '{"text":"up 40%"}') returning id`,
    );
    const alertId = Number(alert.rows[0].id);

    const c = await sdkClient(app, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] });
    const g = await app.owner.query<{ id: string }>("select id from mcp_grant where client_id = $1", [c.clientId]);
    const grantId = Number(g.rows[0].id);

    // tools/list: the connector enum is exactly the config's enabled connector ids; the annotations as section 8.4.
    const listed = await c.client.listTools();
    const rc = listed.tools.find((t) => t.name === "request_collect");
    assert.ok(rc, "request_collect is listed");
    const prop = (rc.inputSchema.properties ?? {}).connector as { enum?: string[] } | undefined;
    assert.deepEqual([...(prop?.enum ?? [])].sort(), [...enabled].sort(), "the connector enum equals the enabled connector ids");
    assert.ok(!(prop?.enum ?? []).includes("spare"), "a disabled connector is not offered");
    assert.equal(rc.annotations?.destructiveHint, false);
    assert.equal(rc.annotations?.idempotentHint, true);
    const st = listed.tools.find((t) => t.name === "action_status");
    assert.equal(st?.annotations?.readOnlyHint, true);
    const ack = listed.tools.find((t) => t.name === "acknowledge_alert");
    assert.equal(ack?.annotations?.destructiveHint, false);
    assert.equal(ack?.annotations?.idempotentHint, true);

    // request_collect: one row; a second while queued is "already queued".
    const q1 = assertEnvelope((await c.client.callTool({ name: "request_collect", arguments: { connector: "openai" } })) as ToolCallResult);
    assert.equal(q1.status, "queued");
    const collectId = Number(q1.id);
    assert.ok(collectId > 0);
    const q2 = assertEnvelope((await c.client.callTool({ name: "request_collect", arguments: { connector: "openai" } })) as ToolCallResult);
    assert.equal(q2.status, "already_queued");

    // A disabled or unknown connector is bad_input, and audited.
    for (const connector of ["spare", "nope"]) {
      const bad = (await c.client.callTool({ name: "request_collect", arguments: { connector } })) as ToolCallResult;
      assert.equal(bad.isError, true);
      assert.equal(textOf(bad), "bad_input");
    }
    const badRows = await app.owner.query<{ n: number }>("select count(*)::int as n from mcp_audit where tool = 'request_collect' and outcome = 'bad_input' and grant_id = $1", [grantId]);
    assert.equal(badRows.rows[0].n, 2, "both bad connector calls are audited as bad_input");

    // acknowledge_alert: one row, no alert change yet.
    const a1 = assertEnvelope((await c.client.callTool({ name: "acknowledge_alert", arguments: { alert_id: alertId } })) as ToolCallResult);
    assert.equal(a1.status, "queued");
    const ackId = Number(a1.id);
    const before = await app.owner.query("select state, action_by from alert where id = $1", [alertId]);
    assert.equal(before.rows[0].state, "open", "the web service never changes the alert itself");

    const s1 = assertEnvelope((await c.client.callTool({ name: "action_status", arguments: { id: collectId } })) as ToolCallResult);
    assert.equal(s1.state, "queued");

    const reqs = await app.owner.query<{ action: string; connector: string | null; alert_id: string | null; grant_id: string; state: string }>(
      "select action, connector, alert_id, grant_id, state from mcp_action_request order by id",
    );
    assert.deepEqual(
      reqs.rows.map((r) => [r.action, r.connector, r.alert_id == null ? null : Number(r.alert_id), Number(r.grant_id), r.state]),
      [
        ["collect", "openai", null, grantId, "queued"],
        ["acknowledge", null, alertId, grantId, "queued"],
      ],
      "exactly one row per action",
    );

    // The collector applies them.
    const seen: (string[] | undefined)[] = [];
    await mcpHousekeeping({
      config: app.config,
      db: app.owner,
      env: {},
      now: app.base.clock.now,
      log: app.base.log,
      collect: async (only) => {
        seen.push(only);
        return GOOD;
      },
    });
    assert.deepEqual(seen, [["openai"]], "one collect for the requested connector");
    const after1 = await app.owner.query<{ state: string; action_by: string; scope_label: string; alert_key: string; scope_key: string; evidence: unknown }>(
      "select state, action_by, scope_label, alert_key, scope_key, evidence from alert where id = $1",
      [alertId],
    );
    assert.deepEqual(after1.rows[0], {
      state: "acknowledged",
      action_by: `MCP grant ${grantId}`,
      scope_label: "Service",
      alert_key: "spike:svc",
      scope_key: "svc",
      evidence: { text: "up 40%" },
    });

    const s2 = assertEnvelope((await c.client.callTool({ name: "action_status", arguments: { id: collectId } })) as ToolCallResult);
    assert.equal(s2.state, "done");
    assert.equal(s2.result, "collected");
    const s3 = assertEnvelope((await c.client.callTool({ name: "action_status", arguments: { id: ackId } })) as ToolCallResult);
    assert.equal(s3.state, "done");
    assert.equal(s3.result, "acknowledged");

    // An unknown id, and another grant's request, are both the fixed code not_found (audited bad_input, one row each),
    // so a caller cannot tell whether another grant's request exists.
    const other = await sdkClient(app, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] });
    for (const [client, id] of [
      [c, collectId + 1000],
      [other, collectId],
    ] as const) {
      const n0 = (await app.owner.query<{ n: number }>("select count(*)::int as n from mcp_audit where tool = 'action_status'")).rows[0].n;
      const r = (await client.client.callTool({ name: "action_status", arguments: { id } })) as ToolCallResult;
      assert.equal(r.isError, true, `action_status ${id}: ${textOf(r)}`);
      assert.equal(textOf(r), "not_found");
      assert.deepEqual(r.structuredContent, { error: "not_found" });
      const rows = (await app.owner.query<{ outcome: string }>("select outcome from mcp_audit where tool = 'action_status' order by id")).rows;
      assert.equal(rows.length, n0 + 1, "exactly one audit row");
      assert.equal(rows.at(-1)?.outcome, "bad_input");
    }
    await other.close();

    // Operate flag re-checked per call: out of authorized_admins → denied_scope; back in → allowed.
    const auth = app.config.web.auth;
    assert.ok(auth);
    const admins = [...auth.authorized_admins];
    auth.authorized_admins = admins.filter((x) => x !== DEFAULT_ADMIN);
    const denied = (await c.client.callTool({ name: "request_collect", arguments: {} })) as ToolCallResult;
    assert.equal(denied.isError, true);
    assert.equal(textOf(denied), "denied_scope");
    auth.authorized_admins = admins;
    const again = assertEnvelope((await c.client.callTool({ name: "request_collect", arguments: {} })) as ToolCallResult);
    assert.equal(again.status, "queued");

    await c.close();
  });

  test("request_collect refuses a push-only connector (collect never reads it): not offered, bad_input, no row", async () => {
    const app = await mcpApp({ dbUrl: DB ?? "", yaml: CC_YAML, tools: TOOLS });
    open.push(app);
    assert.ok(app.config.connectors.some((k) => k.id === "claude-code" && k.enabled), "the config has an enabled push-only connector");
    const c = await sdkClient(app, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] });
    const rc = (await c.client.listTools()).tools.find((t) => t.name === "request_collect");
    const prop = (rc?.inputSchema.properties ?? {}).connector as { enum?: string[] } | undefined;
    assert.ok(!(prop?.enum ?? []).includes("claude-code"), "a push-only connector is not offered");
    const bad = (await c.client.callTool({ name: "request_collect", arguments: { connector: "claude-code" } })) as ToolCallResult;
    assert.equal(bad.isError, true, textOf(bad));
    assert.equal(textOf(bad), "bad_input");
    const n = (await app.owner.query<{ n: number }>("select count(*)::int as n from mcp_action_request")).rows[0].n;
    assert.equal(n, 0, "no request queued");
    await c.close();
  });

  test("already_queued returns this grant's own request id; dedupe is per grant; acknowledge_alert only queues an alert this grant can see", async () => {
    const app = await mcpApp({ dbUrl: DB ?? "", yaml: YAML, tools: TOOLS });
    open.push(app);
    const seed = async (check: string, key: string): Promise<number> =>
      Number(
        (
          await app.owner.query<{ id: string }>(
            `insert into alert (alert_key, check_name, scope_key, scope_label, level, peak_level, state, opened_on, last_flagged_on, evidence)
             values ($1, $2, $1, 'Service', 2, 2, 'open', '2026-12-01', '2026-12-01', '{"text":"x"}') returning id`,
            [key, check],
          )
        ).rows[0].id,
      );
    const spike = await seed("spike", "spike:svc");
    const payment = await seed("payment_failed", "payment_failed:card");
    const limit = await seed("card_limit", "card_limit:card");
    const queued = async () => (await app.owner.query<{ n: number }>("select count(*)::int as n from mcp_action_request")).rows[0].n;

    // A and B: operate grants without highwater:admin (principal.admin false).
    const a = await sdkClient(app, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] });
    const b = await sdkClient(app, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] });
    const call = async (cl: typeof a, name: string, args: Record<string, unknown>) => (await cl.client.callTool({ name, arguments: args })) as ToolCallResult;

    // Admin-only alerts (hidden from list_alerts for this grant) and unknown ids: not_found, nothing queued.
    for (const id of [payment, limit, spike + 100000]) {
      const r = await call(a, "acknowledge_alert", { alert_id: id });
      assert.equal(r.isError, true, `acknowledge_alert ${id} must be refused: ${JSON.stringify(r.structuredContent)}`);
      assert.equal(textOf(r), "not_found");
      assert.deepEqual(r.structuredContent, { error: "not_found" });
    }
    assert.equal(await queued(), 0, "no request queued for a hidden or unknown alert");

    // Same grant twice: already_queued carries the first request's id.
    const a1 = assertEnvelope(await call(a, "acknowledge_alert", { alert_id: spike }));
    assert.equal(a1.status, "queued");
    const a2 = assertEnvelope(await call(a, "acknowledge_alert", { alert_id: spike }));
    assert.equal(a2.status, "already_queued");
    assert.equal(a2.id, a1.id, "already_queued returns the queued request's id");
    const c1 = assertEnvelope(await call(a, "request_collect", { connector: "openai" }));
    const c2 = assertEnvelope(await call(a, "request_collect", { connector: "openai" }));
    assert.equal(c2.status, "already_queued");
    assert.equal(c2.id, c1.id, "request_collect already_queued returns the queued request's id");

    // Grant B: no signal about A's queued rows; it gets its own id, readable through action_status.
    for (const [name, args] of [
      ["acknowledge_alert", { alert_id: spike }],
      ["request_collect", { connector: "openai" }],
    ] as const) {
      const r = assertEnvelope(await call(b, name, args));
      assert.equal(r.status, "queued", `${name}: grant B is not told about grant A's request`);
      assert.ok(Number(r.id) > 0);
      const s = assertEnvelope(await call(b, "action_status", { id: Number(r.id) }));
      assert.equal(s.state, "queued");
    }

    // An admin grant (highwater:admin) sees the admin-only alerts, so it may acknowledge them.
    const adm = await sdkClient(app, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate", "highwater:admin"] });
    const p = assertEnvelope(await call(adm, "acknowledge_alert", { alert_id: payment }));
    assert.equal(p.status, "queued");

    await a.close();
    await b.close();
    await adm.close();
  });
});
