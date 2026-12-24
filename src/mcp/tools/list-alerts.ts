import { z } from "zod";
import type { SpendConfig } from "../../config/index.ts";
import { RECENT_DAYS } from "../../dashboard/model.ts";
import { alertsV2, DEFAULT_VIEW, type AlertTab, type Ctx, type UnseenLine } from "../../dashboard/v2/model.ts";
import { localDays } from "../../local-day.ts";
import type { AlertRow } from "../../spend/alerts.ts";
import { addDays, isoDay } from "../../time.ts";
import { adminAlerts } from "../admin-read.ts";
import { loadCtx } from "../read.ts";
import { alertSpend, alertUnseen, cap, type Form } from "../redact.ts";
import type { McpTool, ToolContext } from "../types.ts";

/**
 * list_alerts (spec 8.1, admin form 8.3): the alerts page's two lists, built only from alertsV2 on the mcp/read.ts
 * context. `spend` is AlertsV2.rows for the asked tab; `unseen` ("paying an account we can't see") is AlertsV2.unseen
 * kept to the lines whose row.state equals the asked state (alertsV2 gives live unseen alerts only, so `closed` returns an
 * empty `unseen`). The admin form is chosen by the principal's effective admin flag only, never by scope alone: it
 * replaces the context's alerts with adminAlerts (mcp/admin-read.ts) and calls alertsV2(c, tab, true), so unseen lines
 * carry the card and the unredacted text. Both lists share one row cap (spend first).
 */

const STATES = ["open", "acknowledged", "closed"] as const satisfies readonly AlertTab[];
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

type Line = { kind: "spend"; a: AlertRow } | { kind: "unseen"; u: UnseenLine };

/** Raw alert rows with their days moved to the org's local days, exactly as context() moves the Ctx's own alerts (v2/model.ts). */
function localAlerts(c: Ctx, rows: AlertRow[]): AlertRow[] {
  const local = localDays(c.config.org.time_zone, c.today);
  const opt = (d: string | null) => (d == null ? null : local(d));
  return rows.map((a) => ({ ...a, openedOn: local(a.openedOn), lastFlaggedOn: local(a.lastFlaggedOn), closedOn: opt(a.closedOn), actionOn: opt(a.actionOn), lastSentDay: opt(a.lastSentDay) }));
}

export function listAlertsTool(config: SpendConfig): McpTool {
  return {
    name: "list_alerts",
    description:
      "Spend alerts and 'paying an account we can't see' alerts, as the alerts page shows them. state: open (default), acknowledged or closed. " +
      `level_min: only alerts at or above this level (0 ok, 1 warn, 2 urgent, 3 critical). since: only alerts opened on or after this day (YYYY-MM-DD, local day in ${config.org.time_zone}). ` +
      "A closed state returns closed spend alerts and an empty unseen list.",
    scope: "highwater:read",
    adminOnly: false,
    input: {
      state: z.enum(STATES).optional(),
      level_min: z.number().int().min(0).max(3).optional(),
      since: z.string().regex(DAY).optional(),
    },
    audit: { state: "keep", level_min: "keep", since: "keep" },
    annotations: { readOnlyHint: true },
    async run(ctx: ToolContext, input: Record<string, unknown>) {
      const state: AlertTab = typeof input.state === "string" && (STATES as readonly string[]).includes(input.state) ? (input.state as AlertTab) : "open";
      const levelMin = typeof input.level_min === "number" ? input.level_min : null;
      const since = typeof input.since === "string" ? input.since : null;
      const form: Form = ctx.principal.admin ? "admin" : "read";
      const { c } = await loadCtx(ctx.config, ctx.readDb, ctx.now, null, DEFAULT_VIEW);
      const m = form === "admin" ? alertsV2({ ...c, alerts: localAlerts(c, await adminAlerts(ctx.readDb, addDays(isoDay(ctx.now), -RECENT_DAYS))) }, state, true) : alertsV2(c, state, false);
      const keep = (level: number, openedOn: string) => (levelMin == null || level >= levelMin) && (since == null || openedOn >= since);
      const lines: Line[] = [
        ...m.rows.filter((a) => keep(a.level, a.openedOn)).map((a): Line => ({ kind: "spend", a })),
        ...m.unseen.filter((u) => u.row.state === state && keep(u.level, u.openedOn)).map((u): Line => ({ kind: "unseen", u })),
      ];
      const capped = cap(lines, ctx.config.web.mcp.max_rows);
      const spend: Record<string, unknown>[] = [];
      const unseen: Record<string, unknown>[] = [];
      for (const l of capped.rows) {
        if (l.kind === "spend") spend.push(alertSpend(l.a));
        else unseen.push(alertUnseen(l.u, form));
      }
      return { rows: capped.rows.length, truncated: capped.truncated, data: { state, spend, unseen }, admin: form === "admin" };
    },
  };
}
