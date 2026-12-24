import type { SpendConfig } from "../../config/index.ts";
import { readRuns } from "../../dashboard/queries.ts";
import { sourceFreshness } from "../../freshness.ts";
import { cap, freshness } from "../redact.ts";
import type { McpTool, ToolContext } from "../types.ts";

/**
 * data_freshness (spec 8.1): per connector, sourceFreshness(config, runs, now) through the allowlist: id, type, ok, okAt
 * and lastAttemptAt (in config.org.time_zone with the abbreviation), hoursAgo, newestDay. Never lastError (its text can
 * hold vendor detail) and no error class. The same output for every principal.
 */
export function dataFreshnessTool(config: SpendConfig): McpTool {
  return {
    name: "data_freshness",
    description: `How fresh each data source is: whether its last good read is within its allowed lag, when that read was (${config.org.time_zone} time), hours since, and the newest day it holds.`,
    scope: "highwater:read",
    adminOnly: false,
    input: {},
    audit: {},
    annotations: { readOnlyHint: true },
    async run(ctx: ToolContext) {
      const runs = await readRuns(ctx.readDb);
      const capped = cap(sourceFreshness(ctx.config, runs, ctx.now), ctx.config.web.mcp.max_rows);
      const sources = capped.rows.map((s) => freshness(s, ctx.config.org.time_zone));
      return { rows: sources.length, truncated: capped.truncated, data: { sources }, admin: false };
    },
  };
}
