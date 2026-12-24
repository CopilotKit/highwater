import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { CLAUDE_CODE_TYPE, type ClaudeCodeOptions } from "../../connectors/claude-code/index.ts";
import { readReported } from "../../dashboard/queries.ts";
import { billedFor, claudeCodeSection } from "../../dashboard/v2/claude-code.ts";
import { contributorsV2, DEFAULT_VIEW, monthParam } from "../../dashboard/v2/model.ts";
import { adminReported } from "../admin-read.ts";
import { loadCtx } from "../read.ts";
import { cap, capNested, claudeCode, seatLine } from "../redact.ts";
import type { McpTool } from "../types.ts";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * subscription_spend (spec 8.2, admin form 8.3): only what highwater stores, on the mcp/read.ts context for the month.
 * (1) `seat_line_items`: each service whose contributorsV2(c, id).seats is set (vendor line items of kind seat; not a
 * seat count, no cost per seat). (2) `claude_code`, when a claude-code connector is enabled: Claude Code's reported cost
 * by model against the billed extra usage of its configured `billed` line item, read without the person
 * (readReported(..., false)), as the Claude Team service page builds it. The admin form (only with the effective admin
 * flag, `ctx.principal.admin`) adds `claude_code.people`, the per-person rows, from mcp/admin-read.ts.
 */
export function subscriptionSpendTool(config: SpendConfig): McpTool {
  // The enabled claude-code connector and its billed line item, as v2Pages finds them.
  const source = config.connectors.find((k) => k.enabled && k.type === CLAUDE_CODE_TYPE) ?? null;
  const billedItem = source ? (source.options as ClaudeCodeOptions).billed : null;
  return {
    name: "subscription_spend",
    description:
      "Subscription spend for a month (default this month): services with vendor seat or plan line items (total and number of line items; not a seat count), and Claude Code's reported cost by model against the billed extra usage. Per-person Claude Code rows only for an admin token. USD, accrued basis.",
    scope: "highwater:read",
    adminOnly: false,
    input: { month: z.string().regex(MONTH).optional() },
    audit: { month: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      const month = typeof input.month === "string" ? input.month : null;
      const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, month, DEFAULT_VIEW);
      const admin = ctx.principal.admin;

      // contributorsV2 only for services that have a seat line item at all (the rest have no `seats`).
      const withSeats = new Set(c.read.contributors.filter((n) => n.kind === "seat").map((n) => n.service));
      const seatRows = c.read.services
        .filter((s) => withSeats.has(s.id))
        .flatMap((s) => {
          const seats = contributorsV2(c, s.id)?.seats;
          return seats ? [{ id: s.id, name: s.name, seats }] : [];
        })
        .sort((x, y) => y.seats.mtd - x.seats.mtd || x.id.localeCompare(y.id));
      // One max_rows budget for every list: seat line items first, then Claude Code's models, then the admin's per-person
      // rows from what is left, each person's models counted as rows as the person is.
      const maxRows = ctx.config.web.mcp.max_rows;
      const seats = cap(seatRows, maxRows);
      let rows = seats.rows.length;
      let truncated = seats.truncated;

      let claude: ReturnType<typeof claudeCode> | null = null;
      if (source) {
        const { from, to } = c.period;
        const billed = billedItem ? billedFor(c.read.facts, c.read.contributors, billedItem.service, billedItem.item, from, to) : 0;
        const section = claudeCodeSection(await readReported(ctx.readDb, source.id, from, to, false), billed, false);
        const models = cap(section.models, maxRows - rows);
        rows += models.rows.length;
        truncated ||= models.truncated;
        claude = claudeCode({ ...section, models: models.rows }, "read");
        if (admin) {
          const byPerson = claudeCodeSection(await adminReported(ctx.readDb, source.id, from, to), billed, true);
          const people = capNested(byPerson.people ?? [], maxRows - rows, (p) => p.models, (p, kept) => ({ ...p, models: kept }));
          rows += people.count;
          truncated ||= people.truncated;
          claude = { ...claude, people: claudeCode({ ...byPerson, people: people.rows }, "admin").people ?? [] };
        }
      }
      return {
        rows,
        truncated,
        admin,
        data: { month: monthParam(c.cal.m0), seat_line_items: seats.rows.map(seatLine), claude_code: claude },
      };
    },
  };
}
