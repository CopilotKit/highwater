import type { SpendConfig } from "../../config/index.ts";
import { DEFAULT_VIEW, monthParam, overviewV2, type ServiceLineV2 } from "../../dashboard/v2/model.ts";
import { budgetFor } from "../../spend/evaluate.ts";
import { serviceKey, type ScopedSeries } from "../../spend/series.ts";
import { Level } from "../../types.ts";
import { loadCtx } from "../read.ts";
import { budgetLine, cap } from "../redact.ts";
import type { McpTool } from "../types.ts";
import { monthInput } from "./spend-summary.ts";

/**
 * budget_status: each service with a monthly budget, its spend to date, budget use and status, and `projected` from the
 * kpi.projectedBy entry with the same id (null when the month is not partial or the service has no projection).
 * overviewV2's display lines leave out a service with no spend in either period and no live alert (model.ts), so a
 * budgeted service missing from them is added with spend 0, status OK and its budget use this month (accrued, as the
 * overview's own budget use). `will_go_over` is derived in redact.ts. Contributor-level budgets are not returned.
 */
export function budgetStatusTool(_config: SpendConfig): McpTool {
  return {
    name: "budget_status",
    description:
      "Each service with a monthly budget: spend to date, the budget, how much of it is used, status, the month-end projection (current month only) and whether it will go over. Amounts are USD on the accrued basis.",
    scope: "highwater:read",
    adminOnly: false,
    input: monthInput,
    audit: { month: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      const asked = typeof input.month === "string" ? input.month : null;
      const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, asked, DEFAULT_VIEW);
      const o = overviewV2(c, null);
      const month = monthParam(c.cal.m0);
      const shown = new Set(o.services.map((l) => l.id));
      const quiet: ServiceLineV2[] = [];
      for (const s of c.read.services) {
        if (shown.has(s.id)) continue;
        const key = serviceKey(s.id);
        const x: ScopedSeries = c.set.all.get(key) ?? {
          scope: { key, label: s.name, level: "service", service: s.id, category: s.category, owner: null, kind: null },
          series: { start: "", days: [], list: [], net: [] },
          connector: null,
          name: null,
          firstSeen: null,
        };
        const b = budgetFor(c.config, x);
        if (!b) continue;
        const mtd = x.series.days.reduce((t, d, i) => (d >= c.cal.m0 && d <= c.cal.end ? t + x.series.net[i] : t), 0);
        quiet.push({
          id: s.id,
          name: s.name,
          costType: s.costType,
          counts: "",
          total: 0,
          before: 0,
          gap: null,
          budget: { monthly: b.monthly, used: b.monthly > 0 ? mtd / b.monthly : 0 },
          status: { level: Level.OK, text: "OK" },
          months: [],
        });
      }
      quiet.sort((a, b) => a.name.localeCompare(b.name));
      const projected = new Map(o.cal.partial ? o.kpi.projectedBy.map((p) => [p.id, p.value]) : []);
      const lines = [...o.services.filter((l) => l.budget != null), ...quiet].map((l) => budgetLine(l, projected.get(l.id) ?? null));
      const services = cap(lines, ctx.config.web.mcp.max_rows);
      return { rows: services.rows.length, truncated: services.truncated, data: { month, services: services.rows }, admin: false };
    },
  };
}
