import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebUser } from "../../auth/index.ts";
import { errorDetail, safeError } from "../../errors.ts";
import { configuredReviewIdsOf, reviewedIdsOf } from "../../connectors/spend-source/index.ts";
import { connectorSecrets, type SpendConfig } from "../../config/index.ts";
import { BREX_KINDS, transactionReceipts, type BrexTransaction } from "../../connectors/brex/index.ts";
import { CLAUDE_CODE_TYPE, type ClaudeCodeOptions } from "../../connectors/claude-code/index.ts";
import { loadCardCharges, type Db } from "../../db.ts";
import { defaultFetch } from "../../http.ts";
import { localDays } from "../../local-day.ts";
import { rawRecord } from "../../raw-store.ts";
import type { FetchLike } from "../../types.ts";
import { sourceFreshness } from "../../freshness.ts";
import { arrearsConnectors } from "../../spend/uncovered.ts";
import { addDays, addMonths, DAY_MS, isoDay } from "../../time.ts";
import { forViewer, sheetsOf, type Export } from "../export.ts";
import { csv, xlsx } from "../xlsx.ts";
import { monthEndExport, overviewExport, serviceExport } from "./exports.ts";
import { boundReconcile, closeMonthOf, MATCH_HISTORY_MONTHS, monthEndAccruals, parseReconcile, receiptIds, reconcile, type Bridge, type CardChargeRef, type MonthEnd, type ReconcileAsk } from "./month-end.ts";
import { html, type Html } from "../html.ts";
import { RECENT_DAYS } from "../model.ts";
import { readAlerts, readCardPeople, readCards, readReported, readCoverage, readExcluded, readPaymentEvents, readPersonal, readReviewedCount, readRuns, readServiceProfiles, readSpend } from "../queries.ts";
import { adminOnly, assetServer, downloadServer, fileServer, pageServer, type Page, type Rendered, type ServedFile } from "../serve.ts";
import { cardPeopleSection, type CardPeopleSection } from "./card-people.ts";
import { billedFor, claudeCodeSection } from "./claude-code.ts";
import { CLIENT_JS, CLIENT_SRC } from "./client.ts";
import { dayRange } from "./html.ts";
import { pageV2, type NavV2 } from "./html.ts";
import { adminOverview, alertsV2, biggestService, context, contributorsV2, minDay, monthLast, monthParam, overviewV2, parseMonth, parseView, personalByHolder, REFUND_WINDOW_DAYS, serviceV2, v2WindowStart, type AdminReads, type AlertTab, type Ctx, type SpendChart } from "./model.ts";
import { alertsV2View, cardPeopleView, claudeCodeView, contributorsV2View, monthEndView, overviewV2View, personalV2View, serviceV2View } from "./views.ts";

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface V2Options {
  config: SpendConfig;
  db: Db;
  log: (m: Record<string, unknown>) => void;
  clock: () => Date;
  /** Admins can mark a personal-looking charge as company (dashboard/review.ts): each row gets an [X]. */
  reviews: boolean;
  /** Where the Brex token is read for a receipt (the env var the brex connector's auth names). Default process.env. */
  env?: Record<string, string | undefined>;
  /** Brex API calls for a receipt. Tests pass a fake. */
  fetchImpl?: FetchLike;
  /** The receipt file itself (a presigned link Brex gives). Tests pass a fake. */
  fileFetch?: FileFetch;
}

/** Fetches a presigned file link: its status, type and bytes. */
export type FileFetch = (url: string, headers?: Record<string, string>) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>;

const defaultFileFetch: FileFetch = (url, headers) => fetch(url, { headers, signal: AbortSignal.timeout(30_000) });

/** The receipt types shown in the browser, and their file extension; any other type is saved (an attachment). */
const RECEIPT_TYPES: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** The largest receipt passed through. */
const RECEIPT_MAX_BYTES = 25 * 1024 * 1024;
/** A Brex transaction id as the receipt route takes it. */
const TXN_ID = /^[A-Za-z0-9_-]{1,128}$/;

const TABS: AlertTab[] = ["open", "acknowledged", "closed"];

/** What readAdminParts needs: the config (its reviewed charges), the read pool, the logger and whether reviews are on. */
export interface AdminPartsOptions {
  config: SpendConfig;
  db: Db;
  log: (m: Record<string, unknown>) => void;
  /** Admins can mark a personal-looking charge as company (V2Options.reviews). */
  reviews: boolean;
  /** Who reads: the dashboard logs `web_personal`/`web_excluded`, the MCP `mcp_personal`/`mcp_excluded`. */
  source: "web" | "mcp";
}

/**
 * The admin-only reads for the period (model.ts AdminOverview): the Excluded row, per month of the period (vendor days;
 * the current month through today's UTC bucket), and the personal-looking charges over the whole period (read with
 * REFUND_WINDOW_DAYS before it and after it, up to today, and the charges reviewed as business, only to match refunds).
 * Called for an admin only: for anyone else none of it is read. Logged as `<source>_personal` (the charges and refunds
 * listed, never a refund counted as a charge) and `<source>_excluded` (counts and totals only), so a dashboard read
 * logs `web_*` and an MCP read (mcp/admin-read.ts) `mcp_*`.
 */
export async function readAdminParts(o: AdminPartsOptions, c: Ctx, now: Date): Promise<{ reads: AdminReads; rows: number }> {
  const { db, log } = o;
  // The config's reviewed charges: business ones for the reviewed count; every one they name wins over a stored review.
  const reviewedIds = reviewedIdsOf(o.config.connectors);
  const configuredIds = configuredReviewIdsOf(o.config.connectors);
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
  log({ event: `${o.source}_personal`, from: period.from, to, span: period.span, charges: listed.reduce((n, g) => n + g.count, 0), refunds: listed.reduce((n, g) => n + g.refunds, 0), reviewed: reviewedCount, holders: listed.length });
  log({ event: `${o.source}_excluded`, from: period.from, to, months: period.months.length, total: Math.round(excluded.reduce((t, x) => t + x.total, 0) * 100) / 100 });
  return { reads: { excluded, personal, shown, reviewedCount, reviews: o.reviews, decided: configuredIds }, rows: excludedRows + personal.length };
}

/**
 * Dashboard v2, the approved prototype's layout, at the root: Overview (/), Service drill-down
 * (/service?id=), Contributors (/contributors?service=), Alerts and payment health (/alerts).
 * Behind the login gate; read-only queries (queries.ts) and the shared page wrapper (serve.ts).
 */
export function v2Pages(o: V2Options): Record<string, Page> {
  const { config, db, log, clock } = o;
  const timeZone = config.org.time_zone;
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
const load = async (url: URL, now: Date, from?: string | null): Promise<{ c: Ctx; rows: number }> => {
  // Read from the UTC day of now (it is never before the local date), shown on the local calendar by context().
  const today = isoDay(now);
  const askedRaw = url.searchParams.get("month");
  const asked = parseMonth(askedRaw);
  const view = parseView(url.searchParams);
  // `from`: a page that needs older days than the window (month-end's month, a reconcile's months) reads from there.
  const start = v2WindowStart(today, asked && asked < today ? asked : undefined, view.span);
  const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
    readSpend(db, from && from < start ? from : start, arrears),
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
const adminOpts: AdminPartsOptions = { config, db, log, reviews: o.reviews, source: "web" };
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
  const readCardPeopleCard = async (c: Ctx, service: { id: string; name: string }, source: string): Promise<{ body: Html; section: CardPeopleSection; rows: number }> => {
    const { period } = c;
    const rows = await readCardPeople(db, service.id, source, period.from, period.to);
    const s = cardPeopleSection(rows);
    log({ event: "web_card_people", service: service.id, from: period.from, to: period.to, people: s.people.length, unknown_holders: s.people.filter((p) => !p.known).length, cards: s.people.reduce((n, p) => n + p.cards.length, 0), charges: s.charges, total: Math.round(s.total * 100) / 100, items_not_recorded: rows.filter((r) => r.item == null).length });
    return { body: cardPeopleView(s, service.name, dayRange(period.from, period.to)), section: s, rows: rows.length };
  };
  /** Does the service page show the By person card to an admin? (A card-paid service without the vendor's own per-person data.) */
  const showsCardPeople = (service: { id: string; primaryConnector: string | null }) => service.primaryConnector != null && !vendorPerPerson.has(service.id) && cardPaid(service.primaryConnector);
  /**
   * What a page's spend chart drew: basis, grain, the y-axis floor both bases share, each series and its color, and under
   * cash who is paid later (with what is not charged yet) and who has no payment data. Logged as `web_chart`.
   */
  const logChart = (path: string, ch: SpendChart) =>
    log({ event: "web_chart", path, basis: ch.basis, grain: ch.grain, buckets: ch.buckets.length, from: ch.buckets[0]?.from ?? null, to: ch.buckets[ch.buckets.length - 1]?.to ?? null, yMax: Math.round(ch.yMax), series: ch.keys.map((k) => `${k.name} ${k.color}`), ...(ch.basis === "cash" ? { paidLater: ch.paidLater.map((p) => ({ name: p.name, amount: Math.round(p.amount) })), noPayment: ch.noPayment } : {}) });
  /** A reconcile's bridge: the lines' keys and amounts (dollars, never a name), and whether it tied. Logged as `web_reconcile`. */
  const logBridge = (b: Bridge) =>
    log({ event: "web_reconcile", service: b.service.id, from: b.from, to: b.to, basis: b.basis, ties: b.ties, lines: Object.fromEntries(b.lines.map((l) => [l.key, l.amount])) });

  /** A service page's reconcile: the bridge, or why the months or figure asked for cannot be used (logged as `web_reconcile_rejected`). */
  const bridgeOf = (c: Ctx, id: string, asked: ReconcileAsk | null): { bridge: Bridge | null; error: string | null } => {
    if (!asked) return { bridge: null, error: null };
    const ask = boundReconcile(asked, c.months[c.months.length - 1] ?? null);
    if ("error" in ask) {
      log({ event: "web_reconcile_rejected", service: id, reason: ask.error.split(":")[0] });
      return { bridge: null, error: ask.error };
    }
    return { bridge: reconcile(c, id, ask.from, ask.to, ask.amount), error: null };
  };

  /** The Brex connectors: their card charges get receipt links (month-end), read with their own token. */
  const brexSources = config.connectors.filter((k) => k.type === "brex");
  const env = o.env ?? process.env;
  const fetchImpl = o.fetchImpl ?? defaultFetch;
  const fileFetch = o.fileFetch ?? defaultFileFetch;
  /**
   * The stored Brex card charges of the page's services, their days on the local calendar: read for an admin only (a
   * member's month-end never reads a charge id). Only the id, service, day and amount are kept: never a name or a card.
   */
  const readReceiptCharges = async (c: Ctx): Promise<CardChargeRef[]> => {
    if (!brexSources.length) return [];
    const ids = new Set(brexSources.map((k) => k.id));
    const local = localDays(timeZone, c.today);
    const rows = await loadCardCharges(db, c.read.services.map((s) => s.id));
    return rows.filter((r) => ids.has(r.connector)).map((r) => ({ id: r.externalId, connector: r.connector, service: r.service, day: local(r.day), amount: Number(r.amount) }));
  };

  /**
   * The month-end page's month (?close=YYYY-MM, default the last closed month) and its accruals, read from that month on.
   * For an admin, with the Brex card charges that get receipt links (logged as a count only).
   */
  const loadMonthEnd = async (url: URL, now: Date, admin: boolean): Promise<{ me: MonthEnd; charges: CardChargeRef[]; rows: number }> => {
    const asked = url.searchParams.get("close");
    // A first read to know today's local date and the months with data; then from the month asked, if older than the window.
    const today = isoDay(now);
    const guess = asked && /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? `${asked}-01` : `${today.slice(0, 7)}-01`;
    const { c, rows } = await load(url, now, addMonths(guess, -MATCH_HISTORY_MONTHS));
    const month = closeMonthOf(c, asked);
    const [charges, always, prepaid] = await Promise.all([admin ? readReceiptCharges(c) : Promise.resolve([]), readAlwaysAccrue(db), readPrepaidCredits(db)]);
    const me = monthEndAccruals(c, month, admin ? charges : null, always, undefined, prepaid);
    log({ event: "web_month_end", ...(asked != null ? { asked } : {}), month: monthParam(month), rows: me.rows.length, below: me.below.length, always: always.size, prepaid: prepaid.size, threshold: me.threshold, usage: me.totals.usage, charged: me.totals.charged, accrue: me.totals.accrue, below_accrue: me.belowTotals.accrue, ...(admin ? { receipt_links: receiptIds(me).size } : {}) });
    return { me, charges, rows: rows + charges.length + always.size + prepaid.size };
  };

  /** A plain-text answer of the receipt route (why there is no receipt), logged with its outcome. */
  const answer = (status: number, text: string, detail: Record<string, unknown>): ServedFile => ({ status, type: "text/plain; charset=utf-8", body: `${text}\n`, detail });

  /**
   * GET /receipt?close=YYYY-MM&id=<Brex transaction id>[&n=2]: the Brex receipt of a card charge the month-end page of
   * that month links, fetched from Brex on the click and passed through, never stored. The id must be one the page shows
   * (no open proxy to Brex). Its Brex expense is found from the stored transaction (raw store) by brex transactionReceipts:
   * Brex gives no id that links a settled card transaction to its expense, so it is the expense posted the same day on
   * the same card for the same amount (an exact reference id first, should Brex fill it). The download link (15
   * minutes) is fetched at once and never logged or sent on. Logged as `web_file` with ids, counts and the outcome only.
   */
  const receipt = async (url: URL, now: Date, admin: boolean): Promise<ServedFile> => {
    if (!admin) return answer(403, "admins only", { outcome: "not_admin" });
    const id = url.searchParams.get("id") ?? "";
    if (!TXN_ID.test(id)) return answer(400, "not a Brex transaction id", { outcome: "bad_id" });
    const { me, charges } = await loadMonthEnd(url, now, true);
    const charge = receiptIds(me).has(id) ? charges.find((x) => x.id === id) : undefined;
    if (!charge) return answer(404, "not a card charge on this month-end page", { id, month: monthParam(me.month), outcome: "not_on_page" });
    const k = brexSources.find((x) => x.id === charge.connector);
    const token = k ? connectorSecrets(k, env).token_env : undefined;
    if (!k || !token) return answer(503, `the web service has no Brex token (${k?.auth.token_env ?? "BREX_TOKEN"}), so it cannot read receipts`, { id, outcome: "no_token" });
    const txn = (await rawRecord(db, k.id, BREX_KINDS.transaction, id))?.payload as BrexTransaction | undefined;
    if (!txn || txn.id !== id) return answer(404, "highwater has no stored Brex transaction for this charge", { id, outcome: "no_transaction" });
    const found = await transactionReceipts(token, txn, fetchImpl, log);
    if (!found) return answer(404, "no Brex expense matches this charge (same posted day, card and amount), so there is no receipt to show", { id, outcome: "no_expense" });
    const { receipts } = found;
    const expense = `${found.expenses} expense(s) by ${found.how}`;
    if (!receipts.length) return answer(404, "no receipt in Brex for this charge: none was uploaded or matched in Brex", { id, expense, receipts: 0, outcome: "no_receipt" });
    if (receipts.length > 1 && !url.searchParams.has("n")) {
      const href = (i: number) => `/receipt?close=${monthParam(me.month)}&amp;id=${encodeURIComponent(id)}&amp;n=${i}`;
      const list = receipts.map((_, i) => `<li><a href="${href(i + 1)}">Receipt ${i + 1}</a></li>`).join("");
      return { status: 200, type: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><title>Receipts</title><p>This charge has ${receipts.length} receipts in Brex:</p><ul>${list}</ul>`, detail: { id, expense, receipts: receipts.length, outcome: "listed" } };
    }
    const n = Number(url.searchParams.get("n") ?? "1");
    if (!Number.isInteger(n) || n < 1 || n > receipts.length) return answer(404, `this charge has ${receipts.length} receipt(s)`, { id, expense, receipts: receipts.length, outcome: "no_such_receipt" });
    // A link is presigned; one on Brex's own file host that still asks for a login gets the Brex token, and no other host ever does.
    const link = receipts[n - 1].uris[0];
    const first = await fileFetch(link);
    const got = !first.ok && (first.status === 401 || first.status === 403) && new URL(link).hostname.endsWith(".brex.com") ? await fileFetch(link, { Authorization: `Bearer ${token}` }) : first;
    if (!got.ok) return answer(502, `Brex's receipt link answered ${got.status}: open it again in a minute`, { id, expense, receipts: receipts.length, n, status: got.status, outcome: "link_failed" });
    const size = Number(got.headers.get("content-length") ?? "0");
    if (size > RECEIPT_MAX_BYTES) return answer(502, "the receipt is too large to pass through", { id, expense, n, bytes: size, outcome: "too_large" });
    const body = new Uint8Array(await got.arrayBuffer());
    if (body.byteLength > RECEIPT_MAX_BYTES) return answer(502, "the receipt is too large to pass through", { id, expense, n, bytes: body.byteLength, outcome: "too_large" });
    const type = (got.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = RECEIPT_TYPES[type];
    const file = `receipt-${monthParam(me.month)}-${id}${receipts.length > 1 ? `-${n}` : ""}.${ext ?? "bin"}`;
    return { status: 200, type: ext ? type : "application/octet-stream", body, disposition: { kind: ext ? "inline" : "attachment", file }, detail: { id, expense, receipts: receipts.length, n, outcome: "served" } };
  };

  /** A page's export, cut for the viewer (export.ts forViewer: an admin's flag from the session) and written as .xlsx, or CSV (?format=csv: the first table). */
  const download = downloadServer({ log, clock });
  const files = fileServer({ log, clock });
  const exporter = (path: string, make: (url: URL, now: Date, admin: boolean) => Promise<{ e: Export; rows: number } | null>): Page =>
    download(path, async (url, now, viewer) => {
      const made = await make(url, now, viewer.admin);
      if (!made) return null;
      const e = forViewer(made.e, viewer.admin);
      const { sheets, bold } = sheetsOf(e);
      const detail = { sheets: sheets.length, cells: sheets.reduce((n, s) => n + s.rows.reduce((t, r) => t + r.length, 0), 0) };
      if (url.searchParams.get("format") === "csv") return { file: e.file, ext: "csv", type: "text/csv; charset=utf-8", body: csv(sheets[0] ?? { name: "", rows: [] }), rows: made.rows, detail };
      return { file: e.file, ext: "xlsx", type: XLSX_TYPE, body: xlsx(sheets, bold), rows: made.rows, detail };
    });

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
      const admin = viewer.admin ? await readAdminParts(adminOpts, c, now) : null;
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
        const admin = await readAdminParts(adminOpts, c, now);
        return { status: 200, title: "Personal-looking charges", nav: "overview", body: personalV2View(adminOverview(c.period, admin.reads), c.period, { now, timeZone, url }), rows: rows + admin.rows };
      }),
    ),

    "/service": serve("/service", async (url, now, viewer) => {
      const asked = parseReconcile(url.searchParams);
      const { c, rows } = await load(url, now, asked && !("error" in asked) ? addMonths(asked.from, -MATCH_HISTORY_MONTHS) : null);
      const id = url.searchParams.get("id") || biggestService(c);
      const m = id ? serviceV2(c, id) : null;
      if (!m) return notFound("service", "service", rows);
      if (m.chart) logChart("/service", m.chart);
      const rec = bridgeOf(c, m.service.id, asked);
      if (rec.bridge) logBridge(rec.bridge);
      const body = serviceV2View(m, { now, timeZone, url }, rec.bridge, rec.error);
      const cc = claudeTeam && m.service.id === claudeTeam.service ? await readClaudeCode(c, viewer.admin) : null;
      const source = m.service.primaryConnector;
      const people = viewer.admin && source && showsCardPeople(m.service) ? await readCardPeopleCard(c, m.service, source) : null;
      return { status: 200, title: m.service.name, nav: "service", body: html`${body}${people?.body ?? ""}${cc?.body ?? ""}`, rows: rows + (cc?.rows ?? 0) + (people?.rows ?? 0) };
    }),

    // Every signed-in user (finance included): the unbilled accruals of a closed month (?close=YYYY-MM, default the last one).
    // For an admin, each Brex charge also gets a receipt link (/receipt), and each row the "Always accrue" and "Prepaid"
    // switches (only with the review login that stores them).
    "/month-end": serve("/month-end", async (url, now, viewer) => {
      const { me, rows } = await loadMonthEnd(url, now, viewer.admin);
      return { status: 200, title: "Unbilled accruals", nav: "month-end", body: monthEndView(me, { now, timeZone, url }, viewer.admin && o.reviews), rows };
    }),

    // Admin only (a 404 to anyone else, web.ts; a 403 from the render if it were ever reached): a Brex charge's receipt.
    "/receipt": adminOnly(files("/receipt", (url, now, viewer) => receipt(url, now, viewer.admin))),

    // Download .xlsx (or ?format=csv): what the page with the same query shows. Admin-only parts only for an admin (export.ts forViewer).
    "/export/overview": exporter("/export/overview", async (url, now, admin) => {
      const { c, rows } = await load(url, now);
      const parts = admin ? await readAdminParts(adminOpts, c, now) : null;
      return { e: overviewExport(overviewV2(c, parts?.reads ?? null), url, now, timeZone), rows: rows + (parts?.rows ?? 0) };
    }),
    "/export/service": exporter("/export/service", async (url, now, admin) => {
      const asked = parseReconcile(url.searchParams);
      const { c, rows } = await load(url, now, asked && !("error" in asked) ? addMonths(asked.from, -MATCH_HISTORY_MONTHS) : null);
      const id = url.searchParams.get("id") || biggestService(c);
      const m = id ? serviceV2(c, id) : null;
      if (!m) return null;
      const { bridge } = bridgeOf(c, m.service.id, asked);
      // The By person card (cardholders and their cards): read for an admin only, as on the page; an admin-only sheet.
      const source = m.service.primaryConnector;
      const people = admin && source && showsCardPeople(m.service) ? await readCardPeopleCard(c, m.service, source) : null;
      return { e: serviceExport(m, bridge, url, now, timeZone, people?.section ?? null), rows: rows + (people?.rows ?? 0) };
    }),
    // An admin's also carries the receipt links (an admin-only column: the dashboard's URLs, which open only for a signed-in admin).
    "/export/month-end": exporter("/export/month-end", async (url, now, admin) => {
      const { me, rows } = await loadMonthEnd(url, now, admin);
      return { e: monthEndExport(me, now, timeZone, config.web.public_url ?? ""), rows };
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

// ---- "always accrue": an admin's per-service mark on the month-end page ----

/** The services marked "always accrue" (always_accrue, migration 014). */
export async function readAlwaysAccrue(db: Db): Promise<Set<string>> {
  const r = await db.query<{ service_id: string }>("select service_id from always_accrue");
  return new Set(r.rows.map((x) => x.service_id));
}

/** The address of the toggle. */
export const ALWAYS_ACCRUE_PATH = "/api/month-end/always-accrue";

/** A service id: letters, digits and _ . : - only. */
const SERVICE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** The longest body read. {"service":"…","always":true} is well under it. */
const MAX_ALWAYS_BODY = 1024;
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

class Refused extends Error {
  readonly status: number;
  readonly why: string;
  constructor(status: number, why: string, message: string) {
    super(message);
    this.status = status;
    this.why = why;
  }
}

export type AlwaysAccrueHandler = (req: IncomingMessage, res: ServerResponse, user: WebUser) => Promise<void>;
export type ServiceMarkHandler = AlwaysAccrueHandler;

type MarkOptions = { config: SpendConfig; db: Db; reviewDb: Db; log: (m: Record<string, unknown>) => void };

/** An admin's per-service mark on the month-end page: where it is posted, the table that holds it (one row per marked service), and the body's on/off key (also the log events' prefix is `table`). */
interface ServiceMark {
  path: string;
  table: "always_accrue" | "prepaid_credits";
  key: "always" | "prepaid";
}

const ALWAYS_ACCRUE: ServiceMark = { path: ALWAYS_ACCRUE_PATH, table: "always_accrue", key: "always" };

/**
 * POST /api/month-end/always-accrue {"service":"<id>","always":true|false}: an admin marks a service "always accrue" (its
 * amount counts in the month-end total even under ACCRUAL_THRESHOLD) or clears the mark. Stored in always_accrue (who
 * and when) through the web's review login, like a charge review (dashboard/review.ts), and refused the same way:
 * anyone but an admin 404 (the same as an unknown path); a method other than POST 405; an Origin that is not
 * web.public_url's, or a request a browser marks cross-site, 403; a body that is not JSON 415 (a plain form cannot send
 * one, and a cross-site script cannot without a CORS preflight, which is never answered); a bad body 400; an unknown
 * service 404. Logged as `always_accrue_set` (service, always, who) or `always_accrue_refused` (status and why).
 */
export function alwaysAccrueEndpoint(o: MarkOptions): AlwaysAccrueHandler {
  return serviceMarkEndpoint(o, ALWAYS_ACCRUE);
}

// ---- "prepaid credits": an admin's per-service mark on the month-end page ----

/** The services marked "prepaid credits" (prepaid_credits, migration 015). */
export async function readPrepaidCredits(db: Db): Promise<Set<string>> {
  const r = await db.query<{ service_id: string }>("select service_id from prepaid_credits");
  return new Set(r.rows.map((x) => x.service_id));
}

/** The address of the prepaid toggle. */
export const PREPAID_CREDITS_PATH = "/api/month-end/prepaid";

/**
 * POST /api/month-end/prepaid {"service":"<id>","prepaid":true|false}: an admin marks a service "prepaid credits" (its
 * card charges and invoices are credit purchases: month-end.ts prepaidLedger shows bought, used and balance, and they no
 * longer count as the month's spend or accrual) or clears the mark. Stored in prepaid_credits (who and when), refused
 * exactly as the always-accrue toggle (alwaysAccrueEndpoint). Logged as `prepaid_credits_set` or `prepaid_credits_refused`.
 */
export function prepaidCreditsEndpoint(o: MarkOptions): ServiceMarkHandler {
  return serviceMarkEndpoint(o, { path: PREPAID_CREDITS_PATH, table: "prepaid_credits", key: "prepaid" });
}

function serviceMarkEndpoint(o: MarkOptions, mark: ServiceMark): ServiceMarkHandler {
  const { log } = o;
  const origin = o.config.web.public_url ? new URL(o.config.web.public_url).origin : null;
  return async (req, res, user) => {
    const t0 = Date.now();
    const method = req.method ?? "GET";
    const send = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { ...JSON_HEADERS, ...headers }).end(`${JSON.stringify(body)}\n`);
    };
    let service: string | null = null;
    try {
      if (!user.admin) {
        log({ event: "web_not_found", path: mark.path, reason: "admin_only", admin: false });
        return send(404, { ok: false, error: "not found" });
      }
      if (method !== "POST") throw new Refused(405, "method", "only POST");
      if (!origin || req.headers.origin !== origin) throw new Refused(403, "origin", "cross-site request refused");
      const site = req.headers["sec-fetch-site"];
      if (site != null && site !== "same-origin") throw new Refused(403, "sec_fetch_site", "cross-site request refused");
      if (!/^application\/json(\s*;|$)/i.test(req.headers["content-type"] ?? "")) throw new Refused(415, "content_type", "send the body as application/json");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_ALWAYS_BODY) throw new Refused(413, "body_too_large", "the request body is too large");
      }
      let v: unknown;
      try {
        v = JSON.parse(body);
      } catch {
        throw new Refused(400, "bad_json", "the body is not JSON");
      }
      const b = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      if (typeof b?.service !== "string" || !SERVICE_ID.test(b.service)) throw new Refused(400, "bad_service", "service must be a service id");
      const on = b[mark.key];
      if (typeof on !== "boolean") throw new Refused(400, `bad_${mark.key}`, `${mark.key} must be true or false`);
      service = b.service;
      if (!(await o.db.query("select 1 from service where id = $1", [service])).rows.length) throw new Refused(404, "no_service", "no service has this id");
      // mark.table is one of two constants (ServiceMark), never request input.
      if (on) await o.reviewDb.query(`insert into ${mark.table} (service_id, set_by) values ($1, $2) on conflict (service_id) do update set set_by = excluded.set_by, set_at = now()`, [service, user.email]);
      else await o.reviewDb.query(`delete from ${mark.table} where service_id = $1`, [service]);
      log({ event: `${mark.table}_set`, service, [mark.key]: on, by: user.email, ms: Date.now() - t0 });
      return send(200, { ok: true, service, [mark.key]: on });
    } catch (e) {
      if (e instanceof Refused) {
        log({ event: `${mark.table}_refused`, ...(service ? { service } : {}), method, status: e.status, reason: e.why, by: user.email });
        return send(e.status, { ok: false, error: e.message }, e.status === 405 ? { Allow: "POST" } : {});
      }
      const { code, stack } = errorDetail(e);
      log({ event: `${mark.table}_failed`, ...(service ? { service } : {}), error: safeError(e), ...(code != null ? { code } : {}), ...(stack != null ? { stack } : {}), ms: Date.now() - t0 });
      if (!res.headersSent) send(503, { ok: false, error: "the mark could not be stored; try again" });
    }
  };
}
