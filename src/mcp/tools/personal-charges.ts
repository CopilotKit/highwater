import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { DEFAULT_VIEW } from "../../dashboard/v2/model.ts";
import { adminParts } from "../admin-read.ts";
import { loadCtx } from "../read.ts";
import { capNested, personalGroup } from "../redact.ts";
import type { McpTool } from "../types.ts";

/**
 * personal_charges (spec section 8.3, admin-only): the period's personal-looking card charges by cardholder, as the
 * /personal page lists them. The Ctx comes from mcp/read.ts; the admin parts only from mcp/admin-read.ts, and only with
 * the effective admin flag (S09 answers denied_scope without it; run checks it again). `holder` is an admin filter
 * value: audited as length and HMAC, never kept.
 */
export function personalChargesTool(_config: SpendConfig): McpTool {
  return {
    name: "personal_charges",
    description: "Admin only. Personal-looking card charges in a month, grouped by cardholder. Optional holder filter (part of the name, any case).",
    scope: "highwater:admin",
    adminOnly: true,
    input: {
      month: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional(),
      holder: z.string().min(1).max(200).optional(),
    },
    audit: { month: "keep", holder: "text" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      // The effective admin flag (scope ∧ in authorized_admins today), never the token's scopes alone.
      if (!ctx.principal.admin) throw new Error("personal_charges: no effective admin flag");
      const month = typeof input.month === "string" ? input.month : null;
      const holder = typeof input.holder === "string" ? input.holder.toLowerCase() : null;
      const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, month, DEFAULT_VIEW);
      const { admin } = await adminParts({ config: ctx.config, db: ctx.readDb, log: ctx.log, reviews: false }, c, ctx.now);
      const groups = holder == null ? admin.personal : admin.personal.filter((g) => g.holder.toLowerCase().includes(holder));
      // Each charge counts as a row as its holder does.
      const holders = capNested(groups, ctx.config.web.mcp.max_rows, (g) => g.charges, (g, charges) => ({ ...g, charges }));
      return { rows: holders.count, truncated: holders.truncated, data: { month: c.period.from.slice(0, 7), holders: holders.rows.map(personalGroup) }, admin: true };
    },
  };
}
