import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { DEFAULT_VIEW, monthParam, overviewV2, type OverviewV2 } from "../../dashboard/v2/model.ts";
import { loadCtx } from "../read.ts";
import { cap, summaryLine, summaryTotal } from "../redact.ts";
import type { McpTool, ToolContext } from "../types.ts";

/** The `month` input every overview tool takes: YYYY-MM, default this month. Kept as given in the audit. */
export const monthInput = {
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month as YYYY-MM")
    .optional()
    .describe("The month as YYYY-MM (default: this month). A month without data shows this month."),
};

/**
 * The overview model for one month (spec 8.1/8.2): the Ctx from the MCP's own non-admin loader (mcp/read.ts), never the
 * dashboard's `load`, and overviewV2 with no admin parts. `month` is the month shown (a month without data falls back to
 * the current one, as the dashboard's ?month= does).
 */
export async function overviewFor(ctx: ToolContext, input: Record<string, unknown>): Promise<{ o: OverviewV2; month: string }> {
  const month = typeof input.month === "string" ? input.month : null;
  const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, month, DEFAULT_VIEW);
  return { o: overviewV2(c, null), month: monthParam(c.cal.m0) };
}

/** spend_summary: the month's total against the previous month, and each service line through the allowlist. */
export function spendSummaryTool(_config: SpendConfig): McpTool {
  return {
    name: "spend_summary",
    description:
      "Total spend for a month against the previous month, and each service's spend, change, budget use and status, as the dashboard overview shows them. Amounts are USD on the accrued basis.",
    scope: "highwater:read",
    adminOnly: false,
    input: monthInput,
    audit: { month: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      const { o, month } = await overviewFor(ctx, input);
      const services = cap(
        o.services.map((l) => summaryLine(l, ctx.config)),
        ctx.config.web.mcp.max_rows,
      );
      return { rows: services.rows.length, truncated: services.truncated, data: { month, total: summaryTotal(o.kpi.period), services: services.rows }, admin: false };
    },
  };
}
