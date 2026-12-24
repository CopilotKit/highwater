import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { contributorsV2, defaultGrain, monthParam, serviceV2, type LineItem, type Span, type View } from "../../dashboard/v2/model.ts";
import type { ServiceRow } from "../../db.ts";
import { addMonths, isoDay } from "../../time.ts";
import { loadCtx, readProvisionalMonths } from "../read.ts";
import { capNested, serviceItem, serviceMonth, serviceTotals } from "../redact.ts";
import { type McpTool, ToolError } from "../types.ts";

/** A `from` period is at most this many months, `month` included (spec 8.1). */
export const MAX_FROM_MONTHS = 24;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The months from `from` through `to` ("YYYY-MM"), counted both ends included. */
const monthCount = (from: string, to: string) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;

/** A service by id, else by its name (case ignored). */
function findService(services: readonly ServiceRow[], asked: string): ServiceRow | null {
  const lower = asked.toLowerCase();
  return services.find((s) => s.id === asked) ?? services.find((s) => s.name.toLowerCase() === lower) ?? null;
}

/**
 * service_spend (spec 8.1): one service's per-month totals over the period, month to date, last month and the month
 * before, and its line items, from serviceV2 and contributorsV2 on the mcp/read.ts context. The period is the `span`
 * months ending at `month` (as the dashboard's ?span=), or `from` through `month` (at most 24 months, the same model
 * series read from `from` on). `items` holds at most max_rows rows, children counted. Each month says whether a counted fact in it is still provisional. Refused with not_found when the
 * service is unknown, and with bad_input when both `span` and `from` are given, `from` is after `month`, or the period
 * is over 24 months.
 */
export function serviceSpendTool(_config: SpendConfig): McpTool {
  return {
    name: "service_spend",
    description:
      "One service's spend: per-month totals over the period (provisional when a vendor day may still change), month to date, last month, the month before, and its line items. `service` is an id or a name; the period is `span` months (1, 3, 6, 12) ending at `month` (default this month), or `from` through `month` (at most 24 months). USD, accrued basis.",
    scope: "highwater:read",
    adminOnly: false,
    input: {
      service: z.string().min(1).max(200),
      month: z.string().regex(MONTH).optional(),
      span: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]).optional(),
      from: z.string().regex(MONTH).optional(),
    },
    audit: { service: "text", month: "keep", span: "keep", from: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      const asked = String(input.service);
      const month = typeof input.month === "string" ? input.month : null;
      const from = typeof input.from === "string" ? input.from : null;
      if (from != null && input.span !== undefined) throw new ToolError("bad_input");
      const span: Span = from != null ? 1 : input.span === 3 || input.span === 6 || input.span === 12 ? input.span : 1;
      const view: View = { span, grain: defaultGrain(span), basis: "accrued" };
      // Refused before any read when it is over the limit anyway: the month shown is never before the asked month, nor
      // more than one month before the current UTC month, so these are a subset of the checks after the load.
      if (from != null && monthCount(from, month ?? isoDay(ctx.now).slice(0, 7)) > MAX_FROM_MONTHS + (month ? 0 : 1)) throw new ToolError("bad_input");
      // A `from` period reads its facts from `from` on, so both modes total the same model series (spend/uncovered.ts
      // charges and the local-day rule included).
      const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, month, view, from != null ? `${from}-01` : undefined);
      const svc = findService(c.read.services, asked);
      const m = svc ? serviceV2(c, svc.id) : null;
      const k = svc ? contributorsV2(c, svc.id) : null;
      if (!svc || !m || !k) throw new ToolError("not_found");
      const shown = monthParam(c.cal.m0);

      let months: { month: string; total: number }[];
      if (from != null) {
        if (from > shown) throw new ToolError("bad_input");
        if (monthCount(from, shown) > MAX_FROM_MONTHS) throw new ToolError("bad_input");
        // The service's model series (what m.daily is cut from), per month from `from` through the last day shown.
        const by = new Map<string, number>();
        for (let x = `${from}-01`; x <= c.cal.m0; x = addMonths(x, 1)) by.set(monthParam(x), 0);
        const series = c.set.all.get(`service:${svc.id}`)?.series;
        series?.days.forEach((day, i) => {
          if (day > c.cal.end) return;
          const t = by.get(day.slice(0, 7));
          if (t != null) by.set(day.slice(0, 7), t + (series.net[i] ?? 0));
        });
        months = [...by].map(([month, total]) => ({ month, total }));
      } else {
        // The span's months from the model's daily net over the period (the totals the service page draws).
        const by = new Map(c.period.months.map((x) => [monthParam(x), 0]));
        for (const d of m.daily) {
          const key = d.day.slice(0, 7);
          const t = by.get(key);
          if (t != null) by.set(key, t + d.net);
        }
        months = [...c.period.months].reverse().map((x) => ({ month: monthParam(x), total: by.get(monthParam(x)) ?? 0 }));
      }
      const first = months[0]?.month ?? shown;
      const provisional = await readProvisionalMonths(ctx.readDb, svc.id, `${first}-01`, c.cal.end);
      // Each child counts as a row as its root does.
      const items = capNested(k.items, ctx.config.web.mcp.max_rows, (i) => i.children, (i, children): LineItem => ({ ...i, children }));
      return {
        rows: items.count,
        truncated: items.truncated,
        admin: false,
        data: {
          service: { id: svc.id, name: svc.name },
          month: shown,
          from: first,
          span: from != null ? null : span,
          months: months.map((x) => serviceMonth({ ...x, provisional: provisional.has(x.month) })),
          ...serviceTotals({ mtd: m.period.now, lastMonth: m.lastMonth, monthBefore: m.monthBefore }),
          items: items.rows.map(serviceItem),
        },
      };
    },
  };
}
