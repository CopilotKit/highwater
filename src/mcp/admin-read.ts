import type { SpendConfig } from "../config/index.ts";
import type { Db, ReportedRow } from "../db.ts";
import { readAlerts, readReported } from "../dashboard/queries.ts";
import { readAdminParts } from "../dashboard/v2/index.ts";
import { adminOverview, type AdminOverview, type AdminReads, type Ctx } from "../dashboard/v2/model.ts";
import type { AlertRow } from "../spend/alerts.ts";
import { SPEND_SOURCE_CHARGE } from "./read.ts";
import type { LogFn } from "./types.ts";

/**
 * The MCP's admin-only reads (spec section 8.3). Called only with the effective admin flag (`ctx.principal.admin`):
 * every non-admin field comes from mcp/read.ts, and nothing here is reached by a non-admin call. Read-only pool.
 */

/**
 * The admin parts of the overview (the Excluded row, personal-looking charges), read as the dashboard reads them but
 * logged as `mcp_personal`/`mcp_excluded`, so an MCP call never looks like a dashboard page view.
 */
export async function adminParts(o: { config: SpendConfig; db: Db; log: LogFn; reviews: boolean }, c: Ctx, now: Date): Promise<{ reads: AdminReads; admin: AdminOverview; rows: number }> {
  const { reads, rows } = await readAdminParts({ ...o, source: "mcp" }, c, now);
  return { reads, admin: adminOverview(c.period, reads), rows };
}

/** Every alert as the dashboard reads it (raw evidence, unseen-account cards): only for an admin's list_alerts. */
export function adminAlerts(db: Db, closedSince: string): Promise<AlertRow[]> {
  return readAlerts(db, closedSince);
}

/** A push source's reported usage by person (Claude Code per-person rows): only for an admin's subscription_spend. */
export function adminReported(db: Db, connector: string, fromDay: string, toDay: string): Promise<ReportedRow[]> {
  return readReported(db, connector, fromDay, toDay, true);
}

/** What admin card_transactions may add: card name and last four, the cardholder, and held charges by disposition. */
export type CardInclude = "card" | "holder" | "excluded" | "unclassified";
export const CARD_INCLUDES: readonly CardInclude[] = ["card", "holder", "excluded", "unclassified"];

/** One row of admin card_transactions. Card columns are present only when `include` asked for them. */
export interface AdminCardTransaction {
  day: string;
  amount: number;
  disposition: "counted" | "excluded" | "unclassified";
  /** A counted card charge's service. */
  service?: string;
  /** A held charge's merchant and reason. */
  merchant?: string;
  reason?: string | null;
  /** include "card". */
  card?: string | null;
  card_last4?: string | null;
  /** include "holder". */
  cardholder?: string | null;
}

export interface AdminCardOptions {
  /** Counted card charges of this service only; held charges have no service, so none is returned. */
  service?: string | null;
  /** Held charges whose merchant contains this (case-insensitive; a bound parameter, never SQL). card_charge has no merchant, so no card charge is returned. */
  merchant?: string | null;
  amountMin?: number | null;
  amountMax?: number | null;
  include: readonly CardInclude[];
  /** At most this many rows (newest day first); `truncated` says when more matched. */
  limit: number;
}

/**
 * Admin card_transactions (spec section 8.3): counted card charges (read.ts SPEND_SOURCE_CHARGE) from card_charge (day, service, amount) in
 * [from, to], plus held_charge rows (day, merchant, amount, disposition, reason) of each disposition `include` names.
 * Card columns are selected only when `include` asks ("card": card and last four; "holder": the cardholder), so an
 * admin call without them never reads them. Every value is a bound parameter; only fixed column lists vary.
 */
export async function readAdminCardTransactions(db: Db, from: string, to: string, o: AdminCardOptions): Promise<{ rows: AdminCardTransaction[]; truncated: boolean }> {
  const inc = new Set(o.include);
  const cardCols: ("card" | "card_last4" | "cardholder")[] = [...(inc.has("card") ? (["card", "card_last4"] as const) : []), ...(inc.has("holder") ? (["cardholder"] as const) : [])];
  const held = (["excluded", "unclassified"] as const).filter((d) => inc.has(d));
  const params: unknown[] = [from, to, o.amountMin ?? null, o.amountMax ?? null];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const common = "day between $1::date and $2::date and ($3::float8 is null or amount >= $3::float8) and ($4::float8 is null or amount <= $4::float8)";
  const cols = (prefix: string) => ["day::text as day", "amount::float8 as amount", prefix, ...cardCols].join(", ");
  // Each filter applies to the whole union: a row without the filtered column never matches it. So a service filter
  // drops every held charge (held_charge has no service) and a merchant filter every card charge (no merchant).
  const parts: string[] = [];
  if (o.merchant == null) {
    parts.push(
      `select ${cols("'counted'::text as disposition, service_id as service, null::text as merchant, null::text as reason")}
         from card_charge where ${common} and ${SPEND_SOURCE_CHARGE}${o.service != null ? ` and service_id = ${p(o.service)}` : ""}`,
    );
  }
  if (held.length && o.service == null) {
    parts.push(
      `select ${cols("disposition, null::text as service, merchant, reason")}
         from held_charge where ${common} and disposition = any(${p(held)}::text[])${o.merchant != null ? ` and strpos(lower(merchant), lower(${p(o.merchant)})) > 0` : ""}`,
    );
  }
  if (!parts.length) return { rows: [], truncated: false };
  const sql = `${parts.join(" union all ")} order by day desc, disposition, amount desc limit ${p(o.limit + 1)}`;
  const r = await db.query<{ day: string; amount: number; disposition: AdminCardTransaction["disposition"]; service: string | null; merchant: string | null; reason: string | null; card?: string | null; card_last4?: string | null; cardholder?: string | null }>(sql, params);
  const rows = r.rows.slice(0, o.limit).map((x) => {
    const row: AdminCardTransaction = { day: x.day, amount: Number(x.amount), disposition: x.disposition };
    if (x.disposition === "counted") row.service = x.service ?? "";
    else {
      row.merchant = x.merchant ?? "";
      row.reason = x.reason;
    }
    for (const c of cardCols) row[c] = x[c] ?? null;
    return row;
  });
  return { rows, truncated: r.rows.length > o.limit };
}
