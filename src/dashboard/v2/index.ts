import { configuredReviewIdsOf, reviewedIdsOf } from "../../connectors/spend-source/index.ts";
import type { SpendConfig } from "../../config/index.ts";
import { CLAUDE_CODE_TYPE, type ClaudeCodeOptions } from "../../connectors/claude-code/index.ts";
import type { Db } from "../../db.ts";
import { sourceFreshness } from "../../freshness.ts";
import { arrearsConnectors } from "../../spend/uncovered.ts";
import { addDays, DAY_MS, isoDay } from "../../time.ts";
import { html, type Html } from "../html.ts";
import { RECENT_DAYS } from "../model.ts";
import { readAlerts, readCardPeople, readCards, readReported, readCoverage, readExcluded, readPaymentEvents, readPersonal, readReviewedCount, readRuns, readServiceProfiles, readSpend } from "../queries.ts";
import { adminOnly, assetServer, pageServer, type Page, type Rendered } from "../serve.ts";
import { cardPeopleSection } from "./card-people.ts";
import { billedFor, claudeCodeSection } from "./claude-code.ts";
import { CLIENT_JS, CLIENT_SRC } from "./client.ts";
import { dayRange } from "./html.ts";
import { pageV2, type NavV2 } from "./html.ts";
import { adminOverview, alertsV2, biggestService, context, contributorsV2, minDay, monthLast, monthParam, overviewV2, parseMonth, parseView, personalByHolder, REFUND_WINDOW_DAYS, serviceV2, v2WindowStart, type AdminReads, type AlertTab, type Ctx, type SpendChart } from "./model.ts";
import { alertsV2View, cardPeopleView, claudeCodeView, contributorsV2View, overviewV2View, personalV2View, serviceV2View } from "./views.ts";

export interface V2Options {
  config: SpendConfig;
  db: Db;
  log: (m: Record<string, unknown>) => void;
  clock: () => Date;
  /** Admins can mark a personal-looking charge as company (dashboard/review.ts): each row gets an [X]. */
  reviews: boolean;
}

const TABS: AlertTab[] = ["open", "acknowledged", "closed"];

/**
 * Dashboard v2, the approved prototype's layout, at the root: Overview (/), Service drill-down
 * (/service?id=), Contributors (/contributors?service=), Alerts and payment health (/alerts).
 * Behind the login gate; read-only queries (queries.ts) and the shared page wrapper (serve.ts).
 */
export function v2Pages(o: V2Options): Record<string, Page> {
  const { config, db, log, clock } = o;
  const timeZone = config.org.time_zone;
  // The config's reviewed charges: business ones for the reviewed count; every one they name wins over a stored review.
  const reviewedIds = reviewedIdsOf(config.connectors);
  const configuredIds = configuredReviewIdsOf(config.connectors);
  // Connectors charged in arrears: their card charges beyond the usage they pay (plan, seats) count (spend/uncovered.ts).
  const arrears = arrearsConnectors(config);
  const serve = pageServer<NavV2>({
    log,
    clock,
    timeZone,
    frame: pageV2,
    unavailable: { title: "Unavailable", nav: "overview", body: html`<h1>Data unavailable</h1><p class="empty">The database could not be read. Try again in a minute; /livez shows whether it is reachable.</p>` },
  });

/**
 * Everything a v2 page reads, in parallel, and how many rows that was (for the render log). `url`'s ?month=YYYY-MM
 * picks the month shown (default the current month); a month that is not one, or has no data, falls back to the
 * current month, and the choice is logged as `web_month`. ?span=1|3|6|12 (months ending at it), ?grain=day|week|month
 * and ?basis=accrued|cash cut the page (model.ts parseView); asked for, they are logged as `web_view` with the days covered.
 */
const load = async (url: URL, now: Date): Promise<{ c: Ctx; rows: number }> => {
  // Read from the UTC day of now (it is never before the local date), shown on the local calendar by context().
  const today = isoDay(now);
  const askedRaw = url.searchParams.get("month");
  const asked = parseMonth(askedRaw);
  const view = parseView(url.searchParams);
  const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
    readSpend(db, v2WindowStart(today, asked && asked < today ? asked : undefined, view.span), arrears),
    readAlerts(db, addDays(today, -RECENT_DAYS)),
    readPaymentEvents(db, new Date(now.getTime() - RECENT_DAYS * DAY_MS)),
    readCards(db),
    readRuns(db),
    readCoverage(db),
    readServiceProfiles(db),
  ]);
  const c = context(config, { read, alerts, events, cards, fresh: sourceFreshness(config, runs, now), coverage, profiles }, now, asked, view);
  if (askedRaw != null) {
    const shown = monthParam(c.cal.m0);
    log({ event: "web_month", path: url.pathname, asked: askedRaw, shown, partial: c.cal.partial, ...(shown !== askedRaw ? { reason: asked ? "no data that month" : "not a month (YYYY-MM)" } : {}), months: c.months.length });
  }
  const askedView = ["span", "grain", "basis"].filter((p) => url.searchParams.has(p));
  if (askedView.length) log({ event: "web_view", path: url.pathname, asked: Object.fromEntries(askedView.map((p) => [p, url.searchParams.get(p)])), shown: view, from: c.period.from, to: c.period.to });
  return { c, rows: read.facts.length + alerts.length + events.length + cards.length + runs.size + coverage.size + profiles.size };
};
/**
 * The admin-only reads for the period (model.ts AdminOverview): the Excluded row, per month of the period (vendor days;
 * the current month through today's UTC bucket), and the personal-looking charges over the whole period (read with
 * REFUND_WINDOW_DAYS before it and after it, up to today, and the charges reviewed as business, only to match refunds).
 * Called for an admin only: for anyone else none of it is read. Logged as `web_personal` (the charges and refunds
 * listed, never a refund counted as a charge) and `web_excluded` (counts and totals only).
 */
const readAdminParts = async (c: Ctx, now: Date): Promise<{ reads: AdminReads; rows: number }> => {
  const { period } = c;
  const to = c.cal.partial ? isoDay(now) : c.cal.end;
  const [excluded, personal, reviewedCount] = await Promise.all([
    Promise.all(period.months.map((m) => readExcluded(db, m, m === c.cal.m0 ? to : monthLast(m)))),
    readPersonal(db, addDays(period.from, -REFUND_WINDOW_DAYS), minDay(addDays(to, REFUND_WINDOW_DAYS), isoDay(now)), configuredIds, reviewedIds),
    readReviewedCount(db, reviewedIds, configuredIds, period.from, to),
  ]);
  const excludedRows = excluded.reduce((n, x) => n + x.reasons.reduce((t, r) => t + r.items.length, 0), 0);
  const shown = { from: period.from, to };
  const listed = personalByHolder(personal, shown);
  log({ event: "web_personal", from: period.from, to, span: period.span, charges: listed.reduce((n, g) => n + g.count, 0), refunds: listed.reduce((n, g) => n + g.refunds, 0), reviewed: reviewedCount, holders: listed.length });
  log({ event: "web_excluded", from: period.from, to, months: period.months.length, total: Math.round(excluded.reduce((t, x) => t + x.total, 0) * 100) / 100 });
  return { reads: { excluded, personal, shown, reviewedCount, reviews: o.reviews, decided: configuredIds }, rows: excludedRows + personal.length };
};
  /**
   * The Claude Team service page's Claude Code section (the enabled claude-code connector's `billed`): Claude Code's reported usage over the period,
   * by person only for an admin (for anyone else the email is never read), against the billed extra usage. Logged as
   * `web_claude_code` (totals and counts, never an email); reported above billed is logged as `claude_code_over_billed`.
   */
const claudeCodeSource = config.connectors.find((k) => k.enabled && k.type === CLAUDE_CODE_TYPE) ?? null;
  const claudeTeam = claudeCodeSource ? (claudeCodeSource.options as ClaudeCodeOptions).billed : null;
  const readClaudeCode = async (c: Ctx, admin: boolean): Promise<{ body: Html; rows: number }> => {
    const { period } = c;
    const usage = claudeCodeSource ? await readReported(db, claudeCodeSource.id, period.from, period.to, admin) : [];
    const billed = claudeTeam ? billedFor(c.read.facts, c.read.contributors, claudeTeam.service, claudeTeam.item, period.from, period.to) : 0;
    const s = claudeCodeSection(usage, billed, admin);
    const r2 = (n: number) => Math.round(n * 100) / 100;
    log({ event: "web_claude_code", from: period.from, to: period.to, admin, rows: usage.length, models: s.models.length, people: s.people?.length ?? null, reported: r2(s.reported), billed: r2(s.billed), unattributed: r2(s.unattributed) });
    if (s.over != null) log({ event: "claude_code_over_billed", from: period.from, to: period.to, reported: r2(s.reported), billed: r2(s.billed), over: r2(s.over), reason: "Claude Code's reported cost (list price, seat allowance included) is above the billed extra usage: unattributed shown as 0" });
    return { body: claudeCodeView(s, dayRange(period.from, period.to), admin), rows: usage.length };
  };
  /**
   * Services with the vendor's own per-person data (today the claude-code connector's billed service): their page shows
   * that data, and the cardholders of the card paying the plan would only repeat the plan's card, so they get no By
   * person card. Every other service whose spend source is a card connector gets one, for admins.
   */
  const vendorPerPerson = new Set(claudeTeam ? [claudeTeam.service] : []);
  const cardPaid = (primary: string | null) => config.connectors.find((k) => k.id === primary)?.connector.describe.costType === "card";
  /**
   * The By person card of a card-paid service: read for an admin only (a member's request never reads a name). Logged as
   * `web_card_people` with counts and totals only, never a name or a card.
   */
  const readCardPeopleCard = async (c: Ctx, service: { id: string; name: string }, source: string): Promise<{ body: Html; rows: number }> => {
    const { period } = c;
    const rows = await readCardPeople(db, service.id, source, period.from, period.to);
    const s = cardPeopleSection(rows);
    log({ event: "web_card_people", service: service.id, from: period.from, to: period.to, people: s.people.length, unknown_holders: s.people.filter((p) => !p.known).length, cards: s.people.reduce((n, p) => n + p.cards.length, 0), charges: s.charges, total: Math.round(s.total * 100) / 100, items_not_recorded: rows.filter((r) => r.item == null).length });
    return { body: cardPeopleView(s, service.name, dayRange(period.from, period.to)), rows: rows.length };
  };
  /**
   * What a page's spend chart drew: basis, grain, the y-axis floor both bases share, each series and its color, and under
   * cash who is paid later (with what is not charged yet) and who has no payment data. Logged as `web_chart`.
   */
  const logChart = (path: string, ch: SpendChart) =>
    log({ event: "web_chart", path, basis: ch.basis, grain: ch.grain, buckets: ch.buckets.length, from: ch.buckets[0]?.from ?? null, to: ch.buckets[ch.buckets.length - 1]?.to ?? null, yMax: Math.round(ch.yMax), series: ch.keys.map((k) => `${k.name} ${k.color}`), ...(ch.basis === "cash" ? { paidLater: ch.paidLater.map((p) => ({ name: p.name, amount: Math.round(p.amount) })), noPayment: ch.noPayment } : {}) });
  const notFound = (nav: NavV2, what: string, rows: number): Rendered<NavV2> => ({
    status: 404,
    title: "Not found",
    nav,
    body: html`<h1>No such service</h1><p class="empty">There is no ${what} with that id. <a href="/">Back to the overview</a>.</p>`,
    rows,
  });

  return {
    // The pages' one script (client.ts), behind the login like them; its address carries a hash of its content.
    [new URL(CLIENT_SRC, "http://local").pathname]: assetServer({ log, path: "/assets/v2.js", type: "text/javascript; charset=utf-8", body: CLIENT_JS }),

    "/": serve("/", async (url, now, viewer) => {
      const { c, rows } = await load(url, now);
      // The admin-only parts (the Excluded row, the personal-looking charges): read and drawn for an admin only.
      const admin = viewer.admin ? await readAdminParts(c, now) : null;
      const m = overviewV2(c, admin?.reads ?? null);
      // What the month-end projection is made of: each service's share and how it was projected (the biggest first).
      if (m.kpi.projected) log({ event: "web_projection", month: monthParam(c.cal.m0), today: c.today, total: Math.round(m.kpi.projected.now), services: m.kpi.projectedBy.length, top: m.kpi.projectedBy.slice(0, 15).map((p) => ({ id: p.id, how: p.how, mtd: Math.round(p.mtd), projected: Math.round(p.value) })) });
      logChart("/", m.chart);
      return { status: 200, title: "Overview", nav: "overview", body: overviewV2View(m, c.fresh, { now, timeZone, url }), rows: rows + (admin?.rows ?? 0) };
    }),

    // Admin only (a 404 to anyone else, web.ts): the period's personal-looking charges on a page of their own.
    "/personal": adminOnly(
      serve("/personal", async (url, now) => {
        const { c, rows } = await load(url, now);
        const admin = await readAdminParts(c, now);
        return { status: 200, title: "Personal-looking charges", nav: "overview", body: personalV2View(adminOverview(c.period, admin.reads), c.period, { now, timeZone, url }), rows: rows + admin.rows };
      }),
    ),

    "/service": serve("/service", async (url, now, viewer) => {
      const { c, rows } = await load(url, now);
      const id = url.searchParams.get("id") || biggestService(c);
      const m = id ? serviceV2(c, id) : null;
      if (!m) return notFound("service", "service", rows);
      if (m.chart) logChart("/service", m.chart);
      const body = serviceV2View(m, { now, timeZone, url });
      const cc = claudeTeam && m.service.id === claudeTeam.service ? await readClaudeCode(c, viewer.admin) : null;
      const source = m.service.primaryConnector;
      const people = viewer.admin && source && !vendorPerPerson.has(m.service.id) && cardPaid(source) ? await readCardPeopleCard(c, m.service, source) : null;
      return { status: 200, title: m.service.name, nav: "service", body: html`${body}${people?.body ?? ""}${cc?.body ?? ""}`, rows: rows + (cc?.rows ?? 0) + (people?.rows ?? 0) };
    }),

    "/contributors": serve("/contributors", async (url, now) => {
      const { c, rows } = await load(url, now);
      const id = url.searchParams.get("service") || biggestService(c);
      const m = id ? contributorsV2(c, id) : null;
      if (!m) return notFound("contributors", "service", rows);
      return { status: 200, title: `${m.service.name} contributors`, nav: "contributors", body: contributorsV2View(m, { now, timeZone, url }), rows };
    }),

    "/alerts": serve("/alerts", async (url, now, viewer) => {
      const { c, rows } = await load(url, now);
      const asked = url.searchParams.get("state");
      const tab = TABS.find((t) => t === asked) ?? "open";
      return { status: 200, title: "Alerts & payment health", nav: "alerts", body: alertsV2View(alertsV2(c, tab, viewer.admin), { now, timeZone, url }), rows };
    }),
  };
}
