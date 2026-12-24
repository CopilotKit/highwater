/**
 * list_alerts and data_freshness against an org whose time zone is not US Pacific, on the real surface (real Postgres,
 * the real startWeb with MCP wiring, the SDK client over Streamable HTTP). The clock sits at 5:30 PM PST (8:30 PM EST),
 * when the UTC day is already one day ahead of the org's local day.
 *  - The model-facing descriptions name the configured zone, never a hard-coded "US Pacific" (CR M2-11).
 *  - The admin and read forms of list_alerts return the same closed alerts around the RECENT_DAYS edge (CR M2-10).
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { dataFreshnessTool } from "../src/mcp/tools/data-freshness.ts";
import { listAlertsTool } from "../src/mcp/tools/list-alerts.ts";
import { saveAlert } from "../src/spend/alert-store.ts";
import { addDays, isoDay } from "../src/time.ts";
import { Level } from "../src/types.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, REGULAR, sdkClient } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const ZONE = "America/New_York";
const YAML = DASH_YAML.replace("time_zone: America/Los_Angeles", `time_zone: ${ZONE}`);
/**
 * The next 01:30 UTC after the real time: 5:30 PM PST (8:30 PM EST, 6:30 PM PDT, 9:30 PM EDT), when the UTC day is one
 * ahead of the local day. Later than the app's own start, so its clock only moves forward (rate limiters keep working).
 */
const NOW = (() => {
  const d = new Date();
  d.setUTCHours(1, 30, 0, 0);
  if (d.getTime() <= Date.now()) d.setUTCDate(d.getUTCDate() + 1);
  return d;
})();

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type Client = Awaited<ReturnType<typeof sdkClient>>;

describe("list_alerts and data_freshness in a non-Pacific org near local midnight", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let a: McpApp;
  const clients: Client[] = [];

  before(async () => {
    assert.ok(YAML.includes(`time_zone: ${ZONE}`), "the fixture's zone was replaced");
    a = await mcpApp({ dbUrl: DB ?? "", yaml: YAML, tools: (config) => [listAlertsTool(config), dataFreshnessTool(config)] });
    a.base.clock.now = NOW;
    const utcToday = isoDay(NOW);
    await seedDashboard(a.owner, a.config, utcToday, NOW);
    // Two closed alerts around the RECENT_DAYS edge: one closed on the UTC-day edge, one a day earlier (the local-day edge).
    const closed = (key: string, label: string, closedOn: string) =>
      saveAlert(a.owner, {
        id: null, alertKey: key, check: "spike", scopeKey: `service:${key}`, scopeLabel: label, level: Level.WARN, peakLevel: Level.WARN, sentLevel: Level.OK,
        state: "closed", openedOn: addDays(closedOn, -3), lastFlaggedOn: closedOn, closedOn, closeReason: "back in range", actionOn: null, actionBy: null,
        evidence: { text: label }, owner: null, notionPageId: null, lastSentDay: null,
      });
    await closed("edge-utc", "Edge on the UTC day", addDays(utcToday, -RECENT_DAYS));
    await closed("edge-local", "Edge on the local day", addDays(utcToday, -RECENT_DAYS - 1));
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

  test("tools/list: the descriptions name the org's time zone, not US Pacific", async () => {
    const c = await client(REGULAR, ["highwater:read"]);
    const tools = (await c.client.listTools()).tools.filter((t) => t.name === "list_alerts" || t.name === "data_freshness");
    assert.equal(tools.length, 2);
    for (const t of tools) {
      assert.ok(!String(t.description).includes("Pacific"), `${t.name}: no hard-coded Pacific: ${t.description}`);
      assert.ok(String(t.description).includes(ZONE), `${t.name}: names ${ZONE}: ${t.description}`);
    }
  });

  test("list_alerts: the admin and read forms return the same closed alerts at the RECENT_DAYS edge", async () => {
    const read = await call(await client(REGULAR, ["highwater:read"]), "list_alerts", { state: "closed" });
    const admin = await call(await client(DEFAULT_ADMIN, ["highwater:read", "highwater:admin"]), "list_alerts", { state: "closed" });
    assert.equal(read.isError, undefined, `read: ${read.content?.[0]?.text}`);
    assert.equal(admin.isError, undefined, `admin: ${admin.content?.[0]?.text}`);
    const labels = (r: ToolCallResult) => (r.structuredContent?.spend as Record<string, unknown>[]).map((x) => String(x.scopeLabel ?? x.label ?? JSON.stringify(x))).sort();
    assert.ok(labels(read).some((l) => l.includes("Edge on the UTC day")), `read has the UTC-edge alert: ${labels(read)}`);
    assert.deepEqual(labels(admin), labels(read), "both forms use one window");
  });
});
