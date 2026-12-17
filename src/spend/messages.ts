import type { SpendConfig } from "../config/index.ts";
import type { RunInfo } from "../db.ts";
import { localDayLabels, localDays, localToday } from "../local-day.ts";
import { addDays, DAY_MS, fmtLocal } from "../time.ts";
import { Level, LEVEL_NAMES, type LevelValue } from "../types.ts";
import { isOpen, QUIET_CLOSES, UNSEEN_CHECK, type AlertRow, type PlannedAlert } from "./alerts.ts";
import type { DayEval } from "./checks.ts";
import { cardLimitText, cardScopeLabel, declineAmount, outboundVendor, paymentText } from "./evaluate.ts";
import { monthProjection, monthToDate, scopeBilling, sumWindow, topOnDay, type SeriesSet } from "./series.ts";
import { DIGEST_ONLY_CHECKS } from "./notices.ts";
import { unseenAlertText, unseenAlertTitle } from "./unseen.ts";

/** Money in words: whole dollars from $1,000 up, cents below. `cents`: always to the cent (an amount people look up). */
export function money(n: number | null | undefined, currency = "USD", cents = false): string {
  if (n == null || !Number.isFinite(n)) return "?";
  const sym = currency === "USD" ? "$" : `${currency} `;
  const abs = Math.abs(n);
  const s = abs >= 1000 && !cents ? abs.toLocaleString("en-US", { maximumFractionDigits: 0 }) : abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? "-" : ""}${sym}${s}`;
}

const CHECK_NAMES: Record<string, string> = {
  spike: "Spike",
  week_over_week: "Week over week",
  month_pace: "Month running over",
  budget: "Budget",
  daily_budget: "Daily budget",
  new_spender: "New spender",
  payment_failed: "Payment problem",
  card_limit: "Card near limit",
  stale_source: "Stale source",
  [UNSEEN_CHECK]: "Paying an account we can't see",
};
export const checkName = (c: string) => CHECK_NAMES[c] ?? c;

/** The alerts that can carry a card (last four, name) and its holder in their evidence. */
export const CARD_CHECKS: ReadonlySet<string> = new Set(["payment_failed", "card_limit", UNSEEN_CHECK]);

type Outbound = Pick<AlertRow, "check" | "scopeKey" | "scopeLabel" | "evidence">;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * An alert's scope as Slack and Notion name it. A card alert's is rebuilt from its key and evidence, never its stored
 * label: one stored before redaction can name the card ("card <name>", "OpenRouter · card ••4242"). Its vendor is
 * screened for card digits (evaluate.ts outboundVendor): a decline's vendor can be the merchant's raw descriptor.
 */
export function alertScopeLabel(r: Outbound): string {
  if (!CARD_CHECKS.has(r.check)) return r.scopeLabel;
  const vendor = outboundVendor(r.evidence.vendor);
  if (r.check === UNSEEN_CHECK) return vendor;
  if (r.check === "payment_failed") return `${vendor} payment`;
  const [kind, connector] = r.scopeKey.split(":");
  return kind === "card" ? cardScopeLabel(connector ?? "company") : `${vendor} limit notice`;
}

/**
 * An alert's title in Slack, Notion and the digest. A card alert's is rebuilt from its evidence, never a stored title:
 * "paying an account we can't see" has its own (unseen.ts unseenAlertTitle), any other is the check's name and the
 * scope (alertScopeLabel: no card or holder). Any other alert: the title its check wrote into the evidence, else the same.
 */
export function alertTitle(r: Outbound): string {
  if (r.check === UNSEEN_CHECK) return unseenAlertTitle(r.evidence) ?? `${checkName(r.check)}: ${alertScopeLabel(r)}`;
  if (!CARD_CHECKS.has(r.check) && typeof r.evidence.title === "string" && r.evidence.title) return r.evidence.title;
  return `${checkName(r.check)}: ${alertScopeLabel(r)}`;
}

/** The event id in a payment alert's scope key (`payment:<connector id>:<event id>`, evaluate.ts paymentScopeKey). */
const paymentEventId = (scopeKey: string) => scopeKey.split(":").slice(2).join(":");

/**
 * An alert's words for Slack and Notion, never a card's last four, its name or its holder: those are admin only and
 * stay on the dashboard. A card alert's words are always rebuilt from its evidence, from fields known to be safe, and
 * `text` is not read: stored words may name a card in ways no screen can list ("card ending 7319"). A payment problem
 * says what the live text says (evaluate.ts paymentText: the vendor, what happened, the amount tried, the reason); a card
 * near its limit, its connector and the numbers; a card paying an account we can't see, unseen.ts unseenAlertText. Any
 * other alert names no card: its words are `text`, by default the stored ones (formatAlert passes the condition's).
 */
export function alertText(r: Outbound, text: string = str(r.evidence.text) ?? ""): string {
  if (!CARD_CHECKS.has(r.check)) return text;
  const e = r.evidence;
  if (r.check === UNSEEN_CHECK) return unseenAlertText(e, true);
  if (r.check === "card_limit") {
    const [kind, connector] = r.scopeKey.split(":");
    const limit = num(e.limit);
    const available = num(e.available);
    const used = num(e.used);
    if (kind === "card") return limit != null && available != null && used != null ? cardLimitText(connector ?? "company", { limit, available, used }) : `${cardScopeLabel(connector ?? "company")} is near its limit`;
    return `${outboundVendor(e.vendor)}: card limit notice`;
  }
  const type = str(e.type) ?? "payment problem";
  const amount = type === "declined" ? declineAmount({ type, externalId: paymentEventId(r.scopeKey), amount: num(e.amount), attempted: e.attempted === true }) : num(e.amount);
  return paymentText({ vendor: e.vendor, type, amount, reason: e.reason, decliningSince: str(e.declining_long_since) });
}

/** An alert's line in the Notion Alerts database's Summary column: its level and alertText. */
export const alertSummary = (r: Outbound & Pick<AlertRow, "level">): string => `${LEVEL_NAMES[r.level]}: ${alertText(r)}`.trim();

/**
 * Where an alert is on the dashboard: its alerts page (sign-in and admin rules apply there), at the alert's section.
 * The base is `outputs.dashboard_url`, else `web.public_url`; null when neither is set.
 */
export function alertLink(config: SpendConfig, r: Pick<AlertRow, "check">): string | null {
  const base = dashboardLink(config);
  if (!base) return null;
  const section = r.check === UNSEEN_CHECK ? "#unseen" : CARD_CHECKS.has(r.check) || r.check === "stale_source" ? "" : "#al";
  return `${base}/alerts${section}`;
}

/**
 * "Notion Alerts", as a Slack link to the Alerts database when one is configured (its id, with or without
 * dashes, is the page URL's last part); else, or when the id is not a Notion id, plain text. Every Slack
 * message that names the database says it through this.
 */
export function notionAlertsLink(config: SpendConfig): string {
  const id = config.outputs.notion.alerts_database_id?.replace(/-/g, "").toLowerCase();
  return id && /^[0-9a-f]{32}$/.test(id) ? `<https://www.notion.so/${id}|Notion Alerts>` : "Notion Alerts";
}

export interface Route {
  channels: string[];
  mentions: string[];
}

/**
 * First matching route wins; else the default route and the level's mentions (warn, urgent or critical). formatAlert
 * adds them only to a new or raised CRITICAL alert (ccDue).
 */
export function routeFor(config: SpendConfig, a: { level: LevelValue; check: string; service: string | null; category: string | null }): Route {
  const lvl = LEVEL_NAMES[a.level].toLowerCase();
  for (const r of config.alerts.routes) {
    const m = r.match;
    if (m.level && m.level !== lvl) continue;
    if (m.check && m.check !== a.check) continue;
    if (m.service && m.service !== a.service) continue;
    if (m.category && m.category !== a.category) continue;
    return { channels: r.to.length ? r.to : config.alerts.default_route ? [config.alerts.default_route] : [], mentions: r.mention };
  }
  const byLevel = a.level >= Level.CRITICAL ? config.alerts.mentions.critical : a.level >= Level.URGENT ? config.alerts.mentions.urgent : config.alerts.mentions.warn;
  return { channels: config.alerts.default_route ? [config.alerts.default_route] : [], mentions: byLevel };
}

/**
 * The service and category an alert routes by. Episodes and conditions carry their scope. A row closed with
 * nothing producing it any more has neither: its scope is looked up by key in the series, else read from the
 * key itself, so its CLOSED notice goes where its OPENED one went.
 */
function routeScope(config: SpendConfig, p: PlannedAlert, set?: SeriesSet): { service: string | null; category: string | null } {
  const categoryOf = (service: string | null) => (service ? config.services.find((s) => s.id === service)?.category ?? null : null);
  const scope = p.episode?.scope ?? p.condition?.scope ?? set?.all.get(p.row.scopeKey)?.scope ?? null;
  if (scope) return { service: scope.service, category: scope.category ?? categoryOf(scope.service) };
  const [kind, a = null] = p.row.scopeKey.split(":");
  if (kind === "category") return { service: null, category: a };
  if (kind === "service" || kind === "contributor") return { service: a, category: categoryOf(a) };
  return { service: null, category: null };
}

/**
 * The route of a planned alert, from its scope (service and category) and the level its notice announces (noticeLevel).
 * The one place alerts are routed.
 */
export function alertRoute(config: SpendConfig, p: PlannedAlert, set?: SeriesSet): Route {
  return routeFor(config, { level: noticeLevel(p.row), check: p.row.check, ...routeScope(config, p, set) });
}

/**
 * The level a notice announces: the alert's peak when it is above today's level. planAlerts posts "raised" when the
 * peak rises above what people were told (alerts.ts), and run.ts marks the peak as told, so the post says the peak.
 */
export const noticeLevel = (row: Pick<AlertRow, "level" | "peakLevel">): LevelValue => Math.max(row.level, row.peakLevel) as LevelValue;

function mentionText(config: SpendConfig, ids: string[]): string {
  return ids.map((id) => (config.people[id]?.slack_id ? `<@${config.people[id].slack_id}>` : `@${config.people[id]?.name ?? id}`)).join(" ");
}

function ownerName(config: SpendConfig, owner: string | null): string {
  return owner ? config.people[owner]?.name ?? owner : "unowned";
}

/**
 * Vendor days are UTC buckets; text names them on the local calendar (local-day.ts). The open bucket is
 * "so far today", even after 4 PM Pacific when it began on the next UTC day.
 */
function dayWords(d: DayEval, ctx: MessageContext): string {
  const t = shownDays(ctx);
  return d.day === ctx.todayVendor ? `so far today (${t.label(d.day)})` : `on ${t.label(d.day)}`;
}

/** The local today and the day labels for one message, in the org time zone. */
function shownDays(ctx: MessageContext): { today: string; label: (utcDay: string) => string; day: (utcDay: string) => string } {
  const tz = ctx.config.org.time_zone;
  const today = localToday(ctx.now, tz);
  return { today, label: localDayLabels(tz, today), day: localDays(tz, today) };
}

export interface MessageContext {
  config: SpendConfig;
  set: SeriesSet;
  todayVendor: string;
  now: Date;
}

/**
 * Whether a notice mentions people (the route's cc): only a CRITICAL alert that is new or whose level rose to CRITICAL,
 * judged by the level the notice announces (noticeLevel: the peak), so a rise to a CRITICAL peak is never posted without
 * it. Any other notice (WARN, URGENT) posts without a cc (alert review, Dec 16, 2026).
 */
export const ccDue = (p: Pick<PlannedAlert, "notice"> & { row: Pick<AlertRow, "level" | "peakLevel"> }): boolean =>
  noticeLevel(p.row) >= Level.CRITICAL && (p.notice === "opened" || p.notice === "raised");

/**
 * One alert in plain words: what was spent, what is usual, the multiple, top contributor, owner, month-end
 * projection, and, on a new or raised CRITICAL alert only (ccDue), a cc of the route's mentions. Pass the route the
 * message is posted to.
 */
export function formatAlert(p: PlannedAlert, ctx: MessageContext, route: Route = alertRoute(ctx.config, p, ctx.set)): string {
  const { config } = ctx;
  const r = p.row;
  const cur = config.org.currency;
  const fmtDay = shownDays(ctx).label;
  const head = `*${LEVEL_NAMES[r.level]}* ${alertTitle(r)}`;
  const link = alertLink(config, r);
  if (p.notice === "closed") return `*CLOSED* ${alertTitle(r)}. ${r.closeReason ?? ""} (open since ${fmtDay(r.openedOn)}).${link ? `\nDashboard: ${link}` : ""}`;
  const lines: string[] = [];
  const e = p.episode;
  if (p.condition) {
    const text = alertText(r, p.condition.text);
    lines.push(typeof r.evidence.title === "string" ? `${head}\n${text}` : `${head}. ${text}.`);
  } else if (e) {
    const last = e.days.at(-1)!;
    const first = e.days[0];
    const basis = config.checks.spike.compare === "net" ? "net" : "list price";
    switch (e.check) {
      case "spike":
        lines.push(`${head}: ${money(last.value, cur)} ${dayWords(last, ctx)} at ${basis}; a usual day is ${money(last.baseline, cur)} (${last.ratio != null ? `${last.ratio.toFixed(1)}x` : "new"}).`);
        if (e.days.length > 1) lines.push(`Open since ${fmtDay(e.openedOn)} (${money(first.value, cur)} against ${money(first.baseline, cur)}); ${e.days.length} days flagged.`);
        break;
      case "week_over_week":
        lines.push(`${head}: last 7 days ${money(last.value, cur)} at ${basis} against ${money(last.baseline, cur)} the 7 before (${last.ratio?.toFixed(1) ?? "?"}x).`);
        break;
      case "month_pace":
        if (e.billing === "monthly") lines.push(`${head}: ${money(last.value, cur)} net billed this month against ${money(last.baseline, cur)} (${last.ratio != null ? `${last.ratio.toFixed(1)}x` : "?x"}); a monthly bill, not extrapolated.`);
        else lines.push(`${head}: this month is on pace for ${money(last.value, cur)} net against ${money(last.baseline, cur)} (${last.ratio != null ? `${last.ratio.toFixed(1)}x` : "?x"}).`);
        break;
      case "budget":
        lines.push(`${head}: ${money(last.value, cur)} net this month, ${Math.round((last.ratio ?? 0) * 100)}% of the ${money(last.baseline, cur)} budget.`);
        break;
      case "daily_budget":
        lines.push(`${head}: ${money(last.value, cur)} net ${dayWords(last, ctx)}, over the ${money(last.baseline, cur)} daily line.`);
        break;
      case "new_spender":
        lines.push(`${head}: first seen recently, ${money(last.value, cur)} at ${basis} ${dayWords(last, ctx)}.`);
        break;
      default:
        lines.push(`${head}.`);
    }
    if (e.scope.service) {
      // The scope's own month: a contributor alert quotes the contributor, not the whole service.
      const own = ctx.set.all.get(e.scope.key);
      const top = e.scope.level === "service" ? topOnDay(ctx.set, e.scope.service, last.day) : null;
      if (top) lines.push(`Top contributor: ${top.kind} ${top.name} (${money(top.list, cur)}).`);
      if (own) lines.push(`Owner: ${ownerName(config, e.scope.owner)}. Month to date ${money(monthToDate(own.series, ctx.todayVendor), cur)} net; on pace for ${money(monthProjection(own.series, ctx.todayVendor, scopeBilling(ctx.set.services, e.scope)), cur)}.`);
    }
  }
  if (p.notice === "raised" && !p.isNew) lines[0] = lines[0].replace(head, `${head} (level rose${r.peakLevel > r.level ? ` to ${LEVEL_NAMES[r.peakLevel]}` : ""})`);
  if (link) lines.push(`Dashboard: ${link}`);
  if (route.mentions.length && ccDue(p)) lines.push(`cc ${mentionText(config, route.mentions)}`);
  return lines.join("\n");
}

export interface DigestInput {
  ctx: MessageContext;
  alerts: AlertRow[];
  runs: Map<string, RunInfo>;
  localDate: string;
  /** Short lines from outside the collector (the AI keys line), one each, shown after the digest's notice lines and before the dashboard link. */
  extra?: string[];
  /**
   * When the previous digest was built (run.ts: its marker's time): the notices the collector noticed after it are this
   * digest's (digestNoticeLines). Left out, a day before ctx.now.
   */
  since?: Date | null;
}

/** Open alerts, worst and most recently flagged first, one line each: the first `max`, then how many more. */
function openAlertLines(open: AlertRow[], fmtDay: (utcDay: string) => string, max = 8): string[] {
  const sorted = [...open].sort((a, b) => b.level - a.level || b.lastFlaggedOn.localeCompare(a.lastFlaggedOn));
  const lines = sorted.slice(0, max).map((a) => `- ${LEVEL_NAMES[a.level]} ${alertTitle(a)} (since ${fmtDay(a.openedOn)}${a.state === "acknowledged" ? ", acknowledged" : ""})`);
  if (sorted.length > max) lines.push(`- and ${sorted.length - max} more`);
  return lines;
}

/**
 * The one message the first live run posts instead of an "opened" notice for each alert that was already open
 * (dry runs and the history backfill found them): what was open, and what posts from now on.
 */
export function formatGoLive(ctx: MessageContext, open: AlertRow[]): string {
  const byLevel = [Level.CRITICAL, Level.URGENT, Level.WARN]
    .map((l) => ({ l, n: open.filter((a) => a.level === l).length }))
    .filter((x) => x.n)
    .map((x) => `${x.n} ${LEVEL_NAMES[x.l].toLowerCase()}`);
  const lines = [
    `*highwater is live*. From now on this channel gets a new alert and an alert whose level rises (a CRITICAL one mentions people), and the spend digest each day at ${ctx.config.outputs.digest.time}, which lists what opened on the slower checks and what closed.`,
  ];
  if (!open.length) {
    lines.push("No alerts were open at go-live.");
    return lines.join("\n");
  }
  const where = ctx.config.outputs.notion.alerts_database_id ? ` They are in the ${notionAlertsLink(ctx.config)} database.` : "";
  lines.push(`${open.length} ${open.length === 1 ? "alert was" : "alerts were"} already open at go-live (${byLevel.join(", ")}). They are not posted one by one.${where}`);
  lines.push(...openAlertLines(open, shownDays(ctx).label));
  return lines.join("\n");
}

/**
 * The dashboard's base URL, for the digest's link and each alert's (alertLink): outputs.dashboard_url, else (unset or
 * empty) the web service's public URL, without a trailing slash; null when neither is set.
 */
export function dashboardLink(config: SpendConfig): string | null {
  return (config.outputs.dashboard_url || config.web.public_url)?.replace(/\/+$/, "") || null;
}

/**
 * The digest's first line: the company's spend yesterday, over 7 days and month to date (net), and how many alerts are
 * open. Spend by service is on the dashboard, behind its sign-in: never in the digest.
 */
export function digestHeadline(d: DigestInput): string {
  const { config, set, todayVendor } = d.ctx;
  const cur = config.org.currency;
  const yesterday = addDays(todayVendor, -1);
  const open = d.alerts.filter((a) => isOpen(a.state)).length;
  const co = set.all.get("company")?.series;
  const spend = co ? ` Yesterday ${money(sumWindow(co, co.net, yesterday, 1), cur)}, 7 days ${money(sumWindow(co, co.net, yesterday, 7), cur)}, month to date ${money(monthToDate(co, todayVendor), cur)} (net).` : "";
  return `*Spend digest* for ${d.localDate}.${spend} Open alerts: ${open}.`;
}

/** At most this many names on one digest line; the rest are counted. */
const DIGEST_LINE_NAMES = 5;

/**
 * An alert as the digest names it: its type and what it is about, never a card or its holder. A card's part of a
 * title (" · card ••1234") is cut off, and a title that still names a card is left as its type alone.
 */
export function digestName(a: Outbound): string {
  const title = alertTitle(a).split(" · ")[0];
  return /••|\bcard\b/i.test(title) ? checkName(a.check) : title;
}

/** "a; b; c and 2 more". */
const nameList = (names: string[]) => `${names.slice(0, DIGEST_LINE_NAMES).join("; ")}${names.length > DIGEST_LINE_NAMES ? ` and ${names.length - DIGEST_LINE_NAMES} more` : ""}`;

/**
 * The notices the digest carries, one short line each: the alerts whose digest notice a run noticed after the previous
 * digest (`since`, else a day before ctx.now) and up to ctx.now (AlertRow.noticedAt, stamped by that run), so each
 * change is listed by one digest, whatever its data day. What closed: an announced alert's CLOSED notice (alerts.ts:
 * a close that posted nothing, never announced or in QUIET_CLOSES, is not listed). What opened: the rest, on the
 * digest-only checks (notices.ts DIGEST_ONLY_CHECKS: week over week, new spender). Empty lines are left out.
 */
export function digestNoticeLines(d: Pick<DigestInput, "ctx" | "alerts" | "since">): string[] {
  const now = d.ctx.now.getTime();
  const since = d.since?.getTime() ?? now - DAY_MS;
  const noticed = d.alerts.filter((a) => a.noticedAt != null && a.noticedAt.getTime() > since && a.noticedAt.getTime() <= now);
  const closed = noticed.filter((a) => a.state === "closed" && a.sentLevel > Level.OK && !QUIET_CLOSES.has(a.closeReason ?? ""));
  const opened = noticed.filter((a) => DIGEST_ONLY_CHECKS.has(a.check) && !closed.includes(a));
  const out: string[] = [];
  if (opened.length) out.push(`New since yesterday: ${nameList(opened.map(digestName))}`);
  if (closed.length) out.push(`Closed since yesterday: ${nameList(closed.map(digestName))}`);
  return out;
}

/**
 * The morning digest, as text or as the comment of the dashboard's daily spend chart (outputs/chart.ts): the headline,
 * open alerts, source health, the notices it carries, DigestInput.extra and the dashboard link. No spend by service:
 * that stays on the dashboard.
 */
export function formatDigest(d: DigestInput): string {
  const { config } = d.ctx;
  const fmtDay = shownDays(d.ctx).label;
  const lines: string[] = [digestHeadline(d)];
  const open = d.alerts.filter((a) => isOpen(a.state));
  if (open.length) lines.push(...openAlertLines(open, fmtDay));
  // Runway-only connectors (no collect) are read by the runway command, not here.
  const src = config.connectors.filter((k) => k.connector.collect).map((k) => {
    if (!k.enabled) return `${k.id} off`;
    const r = d.runs.get(k.id);
    if (!r?.lastOkAt) return `${k.id} never read${r?.lastError ? ` (${r.lastError})` : ""}`;
    return `${k.id} ok ${fmtLocal(r.lastOkAt, config.org.time_zone)}${r.newestDay ? `, newest day ${fmtDay(r.newestDay)}` : ""}${r.gaps ? ` (gaps: ${r.gaps})` : ""}`;
  });
  lines.push(`Sources: ${src.join("; ")}`);
  const unparsed = [...d.runs.values()].reduce((s, r) => s + (r.unparsed ?? 0), 0);
  if (unparsed) lines.push(`Billing mail not understood in the last read: ${unparsed}. Add a rule if it matters.`);
  lines.push(...digestNoticeLines(d), ...(d.extra ?? []).filter((l) => l.trim()));
  const url = dashboardLink(config);
  if (url) lines.push(`Dashboard: ${url}`);
  return lines.join("\n");
}
