import type { SpendConfig } from "../../config/index.ts";
import { cap, forecastService, forecastTotal } from "../redact.ts";
import type { McpTool } from "../types.ts";
import { monthInput, overviewFor } from "./spend-summary.ts";

/**
 * forecast: the dashboard's month-end projection (overviewV2 kpi.projected and kpi.projectedBy, built by projectService;
 * not src/forecast.ts). The model projects only a partial month: any other month gives `projected: null` and no services.
 */
export function forecastTool(_config: SpendConfig): McpTool {
  return {
    name: "forecast",
    description:
      "The month-end spend projection for the current month against last month, and each service's share of it (how it was projected, month to date, projected value). Any other month has no projection. Amounts are USD on the accrued basis.",
    scope: "highwater:read",
    adminOnly: false,
    input: monthInput,
    audit: { month: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      const { o, month } = await overviewFor(ctx, input);
      const partial = o.cal.partial;
      const services = cap(partial ? o.kpi.projectedBy.map(forecastService) : [], ctx.config.web.mcp.max_rows);
      return { rows: services.rows.length, truncated: services.truncated, data: { month, projected: partial ? forecastTotal(o.kpi.projected) : null, services: services.rows }, admin: false };
    },
  };
}
