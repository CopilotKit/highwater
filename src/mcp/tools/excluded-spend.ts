import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { DEFAULT_VIEW } from "../../dashboard/v2/model.ts";
import { adminParts } from "../admin-read.ts";
import { loadCtx } from "../read.ts";
import { capNested, excludedSpend } from "../redact.ts";
import type { McpTool } from "../types.ts";

/**
 * excluded_spend (spec section 8.3, admin-only): the overview's Excluded row for a month, its total and its reasons
 * (exclusion pattern or card rule), each with its accounts or merchants. Never counted in any total. The Ctx comes from
 * mcp/read.ts; the admin parts only from mcp/admin-read.ts, and only with the effective admin flag (S09 answers
 * denied_scope without it; run checks it again). The rows are the reasons and their accounts or merchants.
 */
export function excludedSpendTool(_config: SpendConfig): McpTool {
  return {
    name: "excluded_spend",
    description: "Admin only. Spend kept out of every total in a month (the Excluded row), by reason, with its accounts or merchants.",
    scope: "highwater:admin",
    adminOnly: true,
    input: {
      month: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional(),
    },
    audit: { month: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      // The effective admin flag (scope ∧ in authorized_admins today), never the token's scopes alone.
      if (!ctx.principal.admin) throw new Error("excluded_spend: no effective admin flag");
      const month = typeof input.month === "string" ? input.month : null;
      const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, month, DEFAULT_VIEW);
      const { admin } = await adminParts({ config: ctx.config, db: ctx.readDb, log: ctx.log, reviews: false }, c, ctx.now);
      const reasons = admin.excluded?.reasons ?? [];
      // Each account or merchant counts as a row as its reason does.
      const kept = capNested(reasons, ctx.config.web.mcp.max_rows, (r) => r.items, (r, items) => ({ ...r, items }));
      const excluded = admin.excluded ? excludedSpend({ total: admin.excluded.total, reasons: kept.rows }) : null;
      return { rows: kept.count, truncated: kept.truncated, data: { month: c.period.from.slice(0, 7), excluded }, admin: true };
    },
  };
}
