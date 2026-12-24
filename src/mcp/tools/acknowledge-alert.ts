import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { insertActionRequest } from "../store.ts";
import { type McpTool, type ToolContext, ToolError } from "../types.ts";

/** The checks a non-admin principal never sees: list_alerts leaves them out (mcp/read.ts readMcpAlerts). */
const ADMIN_ONLY_CHECKS = ["payment_failed", "card_limit"];

/**
 * Whether the alert exists and this principal can see it, by list_alerts' rule: an admin sees every alert, anyone else
 * not the admin-only checks. Read through the read-only pool; only the id comes back.
 */
async function visible(ctx: ToolContext, alertId: number): Promise<boolean> {
  const r = ctx.principal.admin
    ? await ctx.readDb.query("select id from alert where id = $1", [alertId])
    : await ctx.readDb.query("select id from alert where id = $1 and check_name <> all($2::text[])", [alertId, ADMIN_ONLY_CHECKS]);
  return r.rows.length > 0;
}

/**
 * `acknowledge_alert` (spec section 8.4, scope highwater:operate): queues one mcp_action_request row, only for an
 * alert this principal can see (else not_found, so a hidden alert and a missing one look the same). The next
 * collector run sets the alert to acknowledged through recordAction (its state guard stays), with action_by the fixed
 * label `MCP grant <grant id>`. The web service never writes the alert table.
 */
export function acknowledgeAlertTool(_config: SpendConfig): McpTool {
  return {
    name: "acknowledge_alert",
    description:
      "Acknowledge a spend alert by its numeric id (alert_id, as list_alerts gives it). Applied at the next hourly collector run; the alert then shows \"Acknowledged by MCP grant <id>\". Returns the request id; check it with action_status.",
    scope: "highwater:operate",
    adminOnly: false,
    input: { alert_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) },
    audit: { alert_id: "keep" },
    annotations: { destructiveHint: false, idempotentHint: true },
    async run(ctx: ToolContext, input: Record<string, unknown>) {
      if (!ctx.principal.operate) throw new Error("acknowledge_alert needs the effective operate flag");
      const alertId = Number(input.alert_id);
      if (!(await visible(ctx, alertId))) throw new ToolError("not_found");
      const r = await insertActionRequest(ctx.mcpDb, ctx.log, { at: ctx.now, grantId: ctx.principal.grantId, action: "acknowledge", connector: null, alertId });
      const data = { status: r.already ? "already_queued" : "queued", id: r.id, alert_id: alertId };
      return { rows: 1, truncated: false, data, admin: false };
    },
  };
}
