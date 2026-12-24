import { changeOf as dashboardChange } from "../dashboard/table.ts";
import type { ClaudeCodeSection } from "../dashboard/v2/claude-code.ts";
import type { Compared, LineItem, PersonalGroup, Projection, ServiceLineV2, UnseenLine } from "../dashboard/v2/model.ts";
import type { ExcludedSpend } from "../db.ts";
import type { SourceFreshness } from "../freshness.ts";
import type { AlertRow } from "../spend/alerts.ts";
import { fmtLocal } from "../time.ts";

/**
 * Allowlisted MCP output (spec section 8). Every tool builds its output only through the shapers here: each copies the
 * fields its allowlist names and nothing else, so a field the model gains later never reaches a client by default.
 * Money comes out in USD as a decimal string rounded to cents (display rounding of the model's JS numbers, accrued basis).
 * Each tool has one non-admin list ("read") and one separate admin list ("admin"); an admin-only tool has no read list.
 * Tools never add the envelope or slice lists themselves: S09 applies `envelope`, and each tool passes its one row list
 * through `cap`.
 */

/** Which allowlist a call uses: "admin" only with the principal's effective admin flag. */
export type Form = "read" | "admin";

/** One allowlist: the field paths (dots for nesting) and which of them are money. */
export interface Shape {
  fields: readonly string[];
  money?: readonly string[];
}

const shape = (fields: readonly string[], money: readonly string[] = []): Shape => ({ fields, money });

const SUMMARY_LINE = shape(["id", "name", "total", "before", "gap", "budget.monthly", "budget.used", "status.level", "status.text"], ["total", "before", "budget.monthly"]);
const SUMMARY_TOTAL = shape(["now", "before", "gap"], ["now", "before"]);
const SERVICE_TOTALS = shape(["mtd", "lastMonth", "monthBefore"], ["mtd", "lastMonth", "monthBefore"]);
const SERVICE_MONTH = shape(["month", "total", "provisional"], ["total"]);
const SERVICE_ITEM = shape(["name", "child", "mtd", "months"], ["mtd", "months"]);
const ALERT_SPEND = shape(["id", "check", "level", "peakLevel", "state", "openedOn", "lastFlaggedOn", "scopeLabel", "evidence.text"]);
const UNSEEN_FIELDS = ["vendor", "title", "text", "level", "openedOn", "row.state", "row.openedOn", "row.actionOn", "row.closedOn"];
const FRESHNESS = shape(["id", "type", "ok", "okAt", "hoursAgo", "newestDay", "lastAttemptAt"]);
const SEAT_LINE = shape(["id", "name", "seats.mtd", "seats.count"], ["seats.mtd"]);
const CLAUDE_CODE = shape(["reported", "billed", "unattributed", "over"], ["reported", "billed", "unattributed", "over"]);
const CLAUDE_MODEL = shape(["model", "cost", "tokenTotal"], ["cost"]);
const CLAUDE_PERSON = shape(["email", "cost", "tokenTotal"], ["cost"]);
const CARD_READ = ["day", "service", "amount", "disposition"];
const FORECAST_TOTAL = shape(["now", "before", "gap"], ["now", "before"]);
const FORECAST_SERVICE = shape(["id", "name", "how", "mtd", "value"], ["mtd", "value"]);
const BUDGET_LINE = shape(["id", "name", "total", "budget.monthly", "budget.used", "status.level", "status.text"], ["total", "budget.monthly"]);
const PERSONAL_GROUP = shape(["holder", "known", "total", "count", "refunds"], ["total", "refunds"]);
const PERSONAL_CHARGE = shape(["id", "day", "merchant", "amount", "card", "cardLast4", "cardholder", "detail"], ["amount"]);
const EXCLUDED = shape(["total"], ["total"]);
const EXCLUDED_REASON = shape(["reason", "total"], ["total"]);
const EXCLUDED_ITEM = shape(["name", "total"], ["total"]);

/**
 * Every tool's allowlists, by the lists its output holds. A tool without admin additions uses the same lists in both
 * forms (an admin gets every non-admin field the same way, spec 8.3). `read: null` = admin-only tool.
 */
export const ALLOW = {
  spend_summary: { read: { total: SUMMARY_TOTAL, service: SUMMARY_LINE }, admin: { total: SUMMARY_TOTAL, service: SUMMARY_LINE } },
  service_spend: { read: { totals: SERVICE_TOTALS, month: SERVICE_MONTH, item: SERVICE_ITEM }, admin: { totals: SERVICE_TOTALS, month: SERVICE_MONTH, item: SERVICE_ITEM } },
  list_alerts: {
    read: { spend: ALERT_SPEND, unseen: shape(UNSEEN_FIELDS) },
    admin: { spend: ALERT_SPEND, unseen: shape([...UNSEEN_FIELDS, "card"]) },
  },
  data_freshness: { read: { source: FRESHNESS }, admin: { source: FRESHNESS } },
  subscription_spend: {
    read: { seat: SEAT_LINE, claude_code: CLAUDE_CODE, model: CLAUDE_MODEL },
    admin: { seat: SEAT_LINE, claude_code: CLAUDE_CODE, model: CLAUDE_MODEL, person: CLAUDE_PERSON },
  },
  card_transactions: {
    read: { charge: shape(CARD_READ, ["amount"]) },
    admin: { charge: shape([...CARD_READ, "merchant", "reason", "card", "card_last4", "cardholder"], ["amount"]) },
  },
  forecast: { read: { total: FORECAST_TOTAL, service: FORECAST_SERVICE }, admin: { total: FORECAST_TOTAL, service: FORECAST_SERVICE } },
  budget_status: { read: { service: BUDGET_LINE }, admin: { service: BUDGET_LINE } },
  personal_charges: { read: null, admin: { group: PERSONAL_GROUP, charge: PERSONAL_CHARGE } },
  excluded_spend: { read: null, admin: { excluded: EXCLUDED, reason: EXCLUDED_REASON, item: EXCLUDED_ITEM } },
} as const satisfies Record<string, { read: Record<string, Shape> | null; admin: Record<string, Shape> }>;

// ---- building blocks ----

/**
 * USD rounded to cents as a decimal string ("1234.57"), as the dashboard's export writes money (dashboard/xlsx.ts csv:
 * `toFixed(2)`), so a refund rounds like a charge ("-1.13" and "1.13"); never "-0.00". NaN or Infinity throws: it is a
 * bug upstream, never an amount to send.
 */
export function money(n: number | null): string | null {
  if (n == null) return null;
  if (!Number.isFinite(n)) throw new Error(`redact: ${n} is not an amount`);
  const s = n.toFixed(2);
  return s === "-0.00" ? "0.00" : s;
}

/** A ratio (budget used, change) to 4 places. */
const ratio = (n: number): number => Math.round(n * 10_000) / 10_000;

export interface PickOptions {
  /** Paths whose numbers (or arrays of numbers) come out as money strings. */
  money?: readonly string[];
  /** The zone a Date leaf is shown in ("Dec 23, 11:05 AM PST"); a Date leaf without one is refused. */
  timeZone?: string;
}

function leaf(v: unknown, path: string, o: PickOptions): unknown {
  const isMoney = o.money?.includes(path) ?? false;
  if (v === undefined || v === null) return null;
  if (typeof v === "number") return isMoney ? money(v) : v;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (v instanceof Date) {
    if (!o.timeZone) throw new Error(`redact: ${path} is a time and no time zone was given`);
    return fmtLocal(v, o.timeZone);
  }
  if (Array.isArray(v) && v.every((x) => x === null || ["number", "string", "boolean"].includes(typeof x)))
    return v.map((x) => (isMoney && typeof x === "number" ? money(x) : x));
  throw new Error(`redact: ${path} is an object; allowlist its fields`);
}

const own = (src: unknown, k: string): unknown => (src != null && typeof src === "object" && Object.hasOwn(src, k) ? (src as Record<string, unknown>)[k] : undefined);

/**
 * A new object with only the named paths ("a", "b.c") copied from `obj`. A missing leaf comes out null; a null parent
 * comes out null (as `budget: null`). A leaf must be a primitive, a Date (with `timeZone`) or an array of primitives:
 * an object leaf throws, so every nested field is named in an allowlist.
 */
export function pick(obj: object, fields: readonly string[], o: PickOptions = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const path = f.split(".");
    let src: unknown = obj;
    let dst = out;
    for (let i = 0; i < path.length; i++) {
      const k = path[i];
      const v = own(src, k);
      if (i === path.length - 1) {
        dst[k] = leaf(v, f, o);
        break;
      }
      if (v == null) {
        if (dst[k] === undefined) dst[k] = null;
        break;
      }
      if (dst[k] == null) dst[k] = {};
      dst = dst[k] as Record<string, unknown>;
      src = v;
    }
  }
  return out;
}

const apply = (obj: object, s: Shape, timeZone?: string) => pick(obj, s.fields, { money: s.money, timeZone });

/**
 * The fields every successful result carries (spec section 8 general rules). Applied by S09, never by a tool, and
 * spread after the tool's data so no tool can replace them. as_of is null when no collector run has succeeded yet (or
 * the run table could not be read); the key is always present.
 */
export function envelope(o: { as_of: string | null; fresh: boolean; truncated: boolean }): { as_of: string | null; fresh: boolean; truncated: boolean; basis: "accrued" } {
  return { as_of: o.as_of, fresh: o.fresh, truncated: o.truncated, basis: "accrued" };
}

/** At most `maxRows` rows, and whether any were cut. Each tool passes its one row list through this. */
export function cap<T>(rows: readonly T[], maxRows: number): { rows: T[]; truncated: boolean } {
  return { rows: rows.slice(0, Math.max(0, maxRows)), truncated: rows.length > maxRows };
}

/**
 * At most `maxRows` rows, each row's nested list counted as rows too: rows in order, a row's children up to what is
 * left. `put` gives the row with its kept children. `count` is the rows kept, children included; `truncated` when any row
 * or child was cut. Every tool that sends a list inside a list passes it through this, never a loop of its own.
 */
export function capNested<T, C>(rows: readonly T[], maxRows: number, children: (r: T) => readonly C[], put: (r: T, kept: C[]) => T): { rows: T[]; count: number; truncated: boolean } {
  const budget = Math.max(0, maxRows);
  let left = budget;
  let truncated = false;
  const out: T[] = [];
  for (const r of rows) {
    if (left === 0) {
      truncated = true;
      break;
    }
    left -= 1;
    const all = children(r);
    const kept = all.slice(0, left);
    if (kept.length < all.length) truncated = true;
    left -= kept.length;
    out.push(put(r, kept));
  }
  return { rows: out, count: budget - left, truncated };
}

/**
 * The change from `before` to `total` as a ratio (0.25 = up 25%), by the dashboard's rule (dashboard/table.ts changeOf,
 * as its export's Change %): null when the comparison is n/a, or when `before` is not positive (nothing, or a net
 * credit, before).
 */
export function changeOf(total: number, before: number, gap: string | null): number | null {
  const c = gap != null ? null : dashboardChange(total, before);
  return c == null || !Number.isFinite(c) ? null : ratio(c);
}

/** budget.used is a ratio of the monthly budget, not money. */
function withRatio(out: Record<string, unknown>): Record<string, unknown> {
  const b = out.budget;
  if (b && typeof b === "object" && "used" in b && typeof b.used === "number") (b as Record<string, unknown>).used = ratio(b.used);
  return out;
}

// ---- spend_summary ----

export interface CategoryConfig {
  services: readonly { id: string; category: string }[];
  categories: readonly { id: string; name: string }[];
}

/** The category name of a service from config.categories (ServiceLineV2 has none). */
export function categoryOf(config: CategoryConfig, serviceId: string): string | null {
  const id = config.services.find((s) => s.id === serviceId)?.category;
  return id == null ? null : (config.categories.find((c) => c.id === id)?.name ?? null);
}

/** One service line of spend_summary, plus derived `change` and `category`. */
export function summaryLine(l: ServiceLineV2, config: CategoryConfig) {
  return { ...withRatio(apply(l, ALLOW.spend_summary.read.service)), change: changeOf(l.total, l.before, l.gap), category: categoryOf(config, l.id) };
}

/** spend_summary's total: the period against the earlier window (overviewV2 kpi.period). */
export function summaryTotal(p: Compared) {
  const o = apply(p, ALLOW.spend_summary.read.total);
  return { total: o.now, before: o.before, gap: o.gap, change: changeOf(p.now, p.before, p.gap) };
}

// ---- service_spend ----

export function serviceTotals(t: { mtd: number; lastMonth: number; monthBefore: number }) {
  return apply(t, ALLOW.service_spend.read.totals);
}

/** One month of the period: its total and whether any counted fact in it is provisional. */
export function serviceMonth(m: { month: string; total: number; provisional: boolean }) {
  return apply(m, ALLOW.service_spend.read.month);
}

/** A root line item and its children: name, child flag, month to date and per-month amounts. */
export function serviceItem(i: LineItem) {
  const s = ALLOW.service_spend.read.item;
  return { ...apply(i.row, s), children: i.children.map((c) => apply(c, s)) };
}

// ---- list_alerts ----

/** A spend alert: only `evidence.text` of its evidence, and only when it is a string. */
export function alertSpend(a: AlertRow) {
  const text = typeof a.evidence.text === "string" ? a.evidence.text : null;
  return apply({ ...a, evidence: { text } }, ALLOW.list_alerts.read.spend);
}

/** A "paying an account we can't see" alert. The card only in the admin form (from alertsV2(..., true)). */
export function alertUnseen(u: UnseenLine, form: Form) {
  return apply(u, ALLOW.list_alerts[form].unseen);
}

// ---- data_freshness ----

/** One source's freshness; times in `timeZone` with its abbreviation. Never lastError or gaps. */
export function freshness(s: SourceFreshness, timeZone: string) {
  return apply(s, ALLOW.data_freshness.read.source, timeZone);
}

// ---- subscription_spend ----

/** A service with vendor seat/plan line items: `total` = seats.mtd, `line_items` = seats.count (not a seat count). */
export function seatLine(x: { id: string; name: string; seats: { mtd: number; count: number } }) {
  const o = apply(x, ALLOW.subscription_spend.read.seat);
  const seats = (o.seats ?? {}) as Record<string, unknown>;
  return { id: o.id, name: o.name, total: seats.mtd ?? null, line_items: seats.count ?? null };
}

/** The Claude Code section: per-model totals; per-person rows only in the admin form. */
export function claudeCode(s: ClaudeCodeSection, form: Form): Record<string, unknown> & { models: Record<string, unknown>[]; people?: Record<string, unknown>[] | null } {
  const a = ALLOW.subscription_spend;
  const models = s.models.map((m) => apply(m, a.read.model));
  const base = { ...apply(s, a.read.claude_code), models };
  if (form !== "admin") return base;
  const people = s.people?.map((p) => ({ ...apply(p, a.admin.person), models: p.models.map((m) => apply(m, a.admin.model)) })) ?? null;
  return { ...base, people };
}

// ---- card_transactions ----

/** A card charge or (admin, with include) a held charge, as mcp/read.ts or mcp/admin-read.ts returns it. */
export interface CardTxnRow {
  day: string;
  service: string | null;
  amount: number;
  disposition: string;
  merchant?: string | null;
  reason?: string | null;
  card?: string | null;
  card_last4?: string | null;
  cardholder?: string | null;
}

export function cardTxn(r: CardTxnRow, form: Form) {
  return apply(r, ALLOW.card_transactions[form].charge);
}

// ---- forecast ----

/** The month-end projection total (kpi.projected): `total`, `last_month`, `gap`; null when the month is not partial. */
export function forecastTotal(p: Compared | null) {
  if (p == null) return null;
  const o = apply(p, ALLOW.forecast.read.total);
  return { total: o.now, last_month: o.before, gap: o.gap };
}

export function forecastService(p: Projection) {
  return apply(p, ALLOW.forecast.read.service);
}

// ---- budget_status ----

/** A service with a budget, its projection (kpi.projectedBy value, or null) and derived `will_go_over`. */
export function budgetLine(l: ServiceLineV2, projected: number | null) {
  const willGoOver = projected == null || l.budget == null ? null : projected > l.budget.monthly;
  return { ...withRatio(apply(l, ALLOW.budget_status.read.service)), projected: money(projected), will_go_over: willGoOver };
}

// ---- admin-only tools ----

export function personalGroup(g: PersonalGroup) {
  const a = ALLOW.personal_charges.admin;
  return { ...apply(g, a.group), charges: g.charges.map((c) => apply(c, a.charge)) };
}

export function excludedSpend(e: ExcludedSpend) {
  const a = ALLOW.excluded_spend.admin;
  return { ...apply(e, a.excluded), reasons: e.reasons.map((r) => ({ ...apply(r, a.reason), items: r.items.map((i) => apply(i, a.item)) })) };
}

// ---- results ----

/** The fixed first text of every admin result (spec 8.3). */
export const ADMIN_NOTICE = "Admin-only data. Do not post to Slack channels, Notion, the digest, the public site, logs or any non-admin export.";

/** Every admin result's `_meta`: bots we build refuse to forward a result marked so. */
export const ADMIN_META = { highwater: { sensitivity: "admin" } } as const;

export interface McpToolResult {
  [k: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  _meta?: typeof ADMIN_META;
}

/** A successful call's MCP result: the JSON text, and for an admin result the notice first and the sensitivity mark. */
export function toolResult(structured: Record<string, unknown>, admin: boolean): McpToolResult {
  const json = JSON.stringify(structured);
  if (!admin) return { content: [{ type: "text", text: json }], structuredContent: structured };
  return { content: [{ type: "text", text: `${ADMIN_NOTICE}\n\n${json}` }], structuredContent: structured, _meta: ADMIN_META };
}
