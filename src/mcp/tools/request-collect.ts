import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { rawPair } from "../../connectors/raw.ts";
import { insertActionRequest } from "../store.ts";
import { type McpTool, type ToolContext, ToolError } from "../types.ts";

/**
 * `request_collect` (spec section 8.4, scope highwater:operate): asks for a forced collector read, for one connector
 * or for all. The web service never runs the collector: it queues one mcp_action_request row, and the next collector
 * run applies it. Per grant, at most one queued request per connector and one for "all connectors"; another is
 * "already queued" and carries that request's id.
 */

/**
 * The connector ids collect reads, in config order: enabled and not push-only (a connector with no fetch/collect, such
 * as claude-code, is received, never read, so a forced read of it would read nothing).
 */
const enabledIds = (config: SpendConfig): string[] => config.connectors.filter((k) => k.enabled && rawPair(k.connector) !== null).map((k) => k.id);

/**
 * The `connector` field. tools/list advertises the enum of readable connectors when the tool was built; the refine
 * re-checks the live config at each call, so a connector disabled since then is bad_input too (S09 validates and
 * audits it). With no readable connector, any value is refused.
 */
function connectorField(config: SpendConfig) {
  const ids = enabledIds(config);
  const live = (id: string) => enabledIds(config).includes(id);
  const [first, ...rest] = ids;
  if (first === undefined) return z.string().refine(live).optional();
  return z.enum([first, ...rest]).refine(live).optional();
}

export function requestCollectTool(config: SpendConfig): McpTool {
  return {
    name: "request_collect",
    description:
      "Ask the collector for a forced read of every enabled connector, or of one (connector). Applied at the next hourly collector run, so it takes effect within about an hour. Returns the request id; check it with action_status.",
    scope: "highwater:operate",
    adminOnly: false,
    input: { connector: connectorField(config) },
    audit: { connector: "keep" },
    annotations: { destructiveHint: false, idempotentHint: true },
    async run(ctx: ToolContext, input: Record<string, unknown>) {
      if (!ctx.principal.operate) throw new Error("request_collect needs the effective operate flag");
      const connector = typeof input.connector === "string" ? input.connector : null;
      if (connector !== null && !enabledIds(ctx.config).includes(connector)) throw new ToolError("bad_input");
      const r = await insertActionRequest(ctx.mcpDb, ctx.log, { at: ctx.now, grantId: ctx.principal.grantId, action: "collect", connector, alertId: null });
      const data = { status: r.already ? "already_queued" : "queued", id: r.id, connector };
      return { rows: 1, truncated: false, data, admin: false };
    },
  };
}
