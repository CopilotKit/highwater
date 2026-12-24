import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { getActionRequest } from "../store.ts";
import { type McpTool, type ToolContext, ToolError } from "../types.ts";

/**
 * `action_status` (spec section 8.4, scope highwater:operate, read only): the state of one of the caller's own action
 * requests (queued, running, done, failed) and its fixed result code. A request made by another grant is not_found,
 * the same as an unknown id.
 */
export function actionStatusTool(_config: SpendConfig): McpTool {
  return {
    name: "action_status",
    description: "The state of an action request this grant made (id from request_collect or acknowledge_alert): queued, running, done or failed, with a fixed result code.",
    scope: "highwater:operate",
    adminOnly: false,
    input: { id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) },
    audit: { id: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx: ToolContext, input: Record<string, unknown>) {
      if (!ctx.principal.operate) throw new Error("action_status needs the effective operate flag");
      const id = Number(input.id);
      const r = await getActionRequest(ctx.mcpDb, id, ctx.principal.grantId);
      if (!r) throw new ToolError("not_found");
      return {
        rows: 1,
        truncated: false,
        data: { id: r.id, action: r.action, connector: r.connector, alert_id: r.alertId, state: r.state, result: r.result },
        admin: false,
      };
    },
  };
}
