import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { CARD_INCLUDES, readAdminCardTransactions, type CardInclude } from "../admin-read.ts";
import { readCardTransactionsPublic } from "../read.ts";
import { loadServices, type ServiceRow } from "../../db.ts";
import { cap, cardTxn, type CardTxnRow } from "../redact.ts";
import { type McpTool, ToolError } from "../types.ts";

/**
 * card_transactions (spec 8.2, admin form 8.3). Non-admin: counted card charges to a service from card_charge only
 * (day, service, amount), never a card column and never a held charge. Admin form, chosen only by the principal's
 * effective admin flag (never by the arguments): the card columns and held charges `include` asks for, and the merchant
 * filter, which applies to held charges only (card_charge has no merchant column). A non-admin call that sends
 * `include` or `merchant` gets the non-admin form; both are ignored.
 */

/** A real calendar day (2026-02-31 is refused here as bad_input, never sent to Postgres). */
const realDay = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const DAY = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "a day, YYYY-MM-DD").refine(realDay, "a calendar day");

/** A service by id, else by its name (case ignored), from the database's service list (as service_spend finds it). */
function findServiceId(services: readonly ServiceRow[], asked: string): string | null {
  const lower = asked.toLowerCase();
  return (services.find((s) => s.id === asked) ?? services.find((s) => s.name.toLowerCase() === lower))?.id ?? null;
}

export function cardTransactionsTool(_config: SpendConfig): McpTool {
  return {
    name: "card_transactions",
    description:
      "Card charges to a service between two days (inclusive), newest first: day, service, amount (USD) and disposition 'counted'. " +
      "Optional service (id or name) and amount range. Admin only (highwater:admin, current admin): include card, holder, " +
      "excluded and unclassified held charges, and a merchant filter on held charges.",
    scope: "highwater:read",
    adminOnly: false,
    input: {
      from: DAY,
      to: DAY,
      service: z.string().min(1).max(200).optional(),
      amount_min: z.number().optional(),
      amount_max: z.number().optional(),
      include: z.array(z.enum(["card", "holder", "excluded", "unclassified"])).max(CARD_INCLUDES.length).optional(),
      merchant: z.string().min(1).max(200).optional(),
    },
    audit: { from: "keep", to: "keep", service: "text", amount_min: "keep", amount_max: "keep", include: "keep", merchant: "text" },
    annotations: { readOnlyHint: true },
    async run(ctx, input) {
      const from = String(input.from);
      const to = String(input.to);
      const amountMin = typeof input.amount_min === "number" ? input.amount_min : undefined;
      const amountMax = typeof input.amount_max === "number" ? input.amount_max : undefined;
      // A reversed range can match nothing: refused, as service_spend refuses its reversed period.
      if (from > to) throw new ToolError("bad_input");
      if (amountMin != null && amountMax != null && amountMin > amountMax) throw new ToolError("bad_input");
      let service: string | undefined;
      if (typeof input.service === "string") {
        service = findServiceId(await loadServices(ctx.readDb), input.service) ?? undefined;
        if (service == null) throw new ToolError("not_found");
      }
      const maxRows = ctx.config.web.mcp.max_rows;

      if (!ctx.principal.admin) {
        const rows = await readCardTransactionsPublic(ctx.readDb, from, to, { service, amountMin, amountMax, limit: maxRows + 1 });
        const c = cap(rows, maxRows);
        return { rows: c.rows.length, truncated: c.truncated, data: { charges: c.rows.map((r) => cardTxn({ ...r, disposition: "counted" }, "read")) }, admin: false };
      }

      const include = Array.isArray(input.include) ? input.include.filter((x): x is CardInclude => CARD_INCLUDES.includes(x as CardInclude)) : [];
      const merchant = typeof input.merchant === "string" ? input.merchant : null;
      const r = await readAdminCardTransactions(ctx.readDb, from, to, { service, merchant, amountMin, amountMax, include, limit: maxRows });
      const c = cap(r.rows, maxRows);
      const charges = c.rows.map((x) => {
        const row: CardTxnRow = { ...x, service: x.service ?? null };
        return cardTxn(row, "admin");
      });
      return { rows: c.rows.length, truncated: c.truncated || r.truncated, data: { charges }, admin: true };
    },
  };
}
