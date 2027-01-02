import type { BudgetConfig, SpendConfig } from "../config/index.ts";
import { LEDGER_DECLINE_PREFIX } from "../connectors/types.ts";
import type { CardRow, PaymentEventRow, RunInfo } from "../db.ts";
import { noDataSince } from "../freshness.ts";
import { DAY_MS, fmtDay } from "../time.ts";
import { Level, type LevelValue, type LogFn } from "../types.ts";
import { replayBudget, replayMonthPace, replayNewSpender, replaySpike, replayWeekOverWeek, type Action, type Episode, type Scope } from "./checks.ts";
import { connectorMatches, globMatch, keyService, scopeBilling, topContributors, trendChecked, type ScopedSeries, type SeriesSet } from "./series.ts";
import { PAYMENT_KEEP_DAYS, paymentProblemKey, type AlertRow } from "./alerts.ts";

/**
 * The budget that applies to a scope, if any. `{service}` alone is the service total; `{service}` with a
 * kind or name, or `{connector}`, is per contributor: connector (id or type), service, kind and name pattern.
 */
export function budgetFor(config: SpendConfig, x: ScopedSeries): { monthly: number; dailyWarn: number | null } | null {
  const s = x.scope;
  const contributor = (sc: BudgetConfig["scope"]) =>
    s.level === "contributor" && (!sc.service || sc.service === s.service) && (!sc.connector || connectorMatches(config, sc.connector, x.connector)) && (!sc.kind || sc.kind === s.kind) && (!sc.name || globMatch(sc.name, x.name ?? ""));
  const match = (b: BudgetConfig) => {
    const sc = b.scope;
    if (sc.total) return s.level === "company";
    if (sc.category) return s.level === "category" && s.category === sc.category;
    if (sc.service && !sc.kind && !sc.name) return s.level === "service" && s.service === sc.service;
    if (sc.service || sc.connector) return contributor(sc);
    return false;
  };
  const b = config.budgets.find(match);
  return b ? { monthly: b.monthly, dailyWarn: b.daily_warn } : null;
}

export interface TrendInput {
  config: SpendConfig;
  set: SeriesSet;
  today: string;
  /** Person actions by `check|scope key`. */
  actions: Map<string, Action[]>;
  /**
   * Contributor scopes to keep checking even when they are not in the top N, so an open alert closes by
   * its own data instead of looking "corrected by vendor" (alerts.ts openScopeKeys).
   */
  keep?: ReadonlySet<string>;
}

/** Every trend check on every scope the config asks for. */
export function evaluateTrends(i: TrendInput): Episode[] {
  const { config, set, today } = i;
  const c = config.checks;
  const want = new Set(c.scopes);
  const out: Episode[] = [];
  const acts = (check: string, s: Scope) => i.actions.get(`${check}|${s.key}`) ?? [];

  // Contributor scopes for the trend checks: the top N of each kind per service, and any with an open alert.
  const trendContributors = new Set<string>(i.keep ?? []);
  for (const svc of config.services) for (const kind of svc.check_kinds) for (const x of topContributors(set, svc.id, kind, today, c.top_contributors)) trendContributors.add(x.scope.key);

  for (const x of set.all.values()) {
    const s = x.scope;
    const isContributor = s.level === "contributor";
    const budget = budgetFor(config, x);
    if (want.has(s.level) && (!isContributor || trendContributors.has(s.key))) {
      // Spike and week over week: metered scopes only (series.ts trendChecked). Month pace knows card and invoice bills.
      if (trendChecked(set.services, s)) {
        const floor = isContributor ? c.spike.floor_contributor : c.spike.floor_service;
        out.push(...replaySpike(s, x.series, c, floor, acts("spike", s), today));
        out.push(...replayWeekOverWeek(s, x.series, c, today));
      }
      out.push(...replayMonthPace(s, x.series, c, budget?.monthly ?? null, today, scopeBilling(set.services, s)));
    }
    // Budgets apply wherever one is set, whatever the trend scopes.
    out.push(...replayBudget(s, x.series, c, budget, today));
    if (isContributor) out.push(...replayNewSpender(s, x.series, c, set.first, x.firstSeen, today));
  }
  return out;
}

/**
 * How spike and week over week treat an open alert's scope, for its close reason, by the scope key (series.ts keyService),
 * so with or without data in the window, and by the same rule as evaluateTrends (trendChecked):
 * - "skipped": a service or contributor scope of a card or invoice billed service;
 * - "unresolved": a service or contributor key that names no registered service (logged, scope_key_unresolved): its
 *   alert closes as such, never as "corrected by vendor";
 * - "checked": anything else, company and category scopes included.
 */
export function trendScope(set: SeriesSet, scopeKey: string, log?: LogFn): "checked" | "skipped" | "unresolved" {
  const service = keyService(set.services, scopeKey);
  if (service != null) return trendChecked(set.services, { service }) ? "checked" : "skipped";
  if (!/^(service|contributor):/.test(scopeKey)) return "checked";
  log?.({ event: "scope_key_unresolved", key: scopeKey });
  return "unresolved";
}

/** A condition true right now (not replayed): a failed payment, a card near its limit, a stale source, a card paying an account we can't see. */
export interface Condition {
  check: string;
  scope: Scope;
  level: LevelValue;
  /** Plain-words summary for the alert. */
  text: string;
  evidence: Record<string, unknown>;
  /**
   * When the condition began; its alert opens on that local day (alerts.ts planAlerts). A payment problem: its oldest
   * attempt in the window. A card paying an account we can't see: its first such charge. Anything else: now.
   */
  since: Date;
  /**
   * A payment problem's key (paymentProblemKey): the one alert for it, whatever event first opened it. A new decline
   * for the same problem updates that alert (alerts.ts planAlerts). Only payment problems have one.
   */
  problem?: string;
}

const pointScope = (key: string, label: string): Scope => ({ key, label, level: "service", service: null, category: null, owner: null, kind: null });

/** A later successful payment from the same vendor settles a failed one. Shared with the dashboard. */
export function isSettled(e: PaymentEventRow, events: PaymentEventRow[]): boolean {
  return events.some((x) => x.type === "succeeded" && x.vendor === e.vendor && x.seenAt > e.seenAt);
}

/** Share of a card's limit used (0..1), or null when the card has no usable limit. Shared with the dashboard. */
export function cardUsedShare(c: Pick<CardRow, "limit" | "available">): number | null {
  if (c.limit == null || c.limit <= 0 || c.available == null) return null;
  return (c.limit - c.available) / c.limit;
}

/** How a card decline is levelled (config `checks.payment`): the amount line, and how long a run of declines may last. */
export interface DeclineRule {
  decline_critical_at: number;
  decline_repeat_days: number;
}

export const DEFAULT_DECLINE_RULE: DeclineRule = { decline_critical_at: 100, decline_repeat_days: 7 };

/** The same merchant on the same card: declines that share this key are one run, one payment problem (paymentProblemKey). */
const declineRun = (e: Pick<PaymentEventRow, "connector" | "vendor" | "card" | "cardLast4">) => paymentProblemKey({ ...e, type: "declined" });

/**
 * When the run of declines that `e` belongs to began: the first decline (not a $0.00 card check, isZeroDecline)
 * from the same merchant on the same card after the vendor's last successful payment before `e`. `e` itself when it
 * starts the run; null when it is not a decline.
 */
export function declineRunStart(e: PaymentEventRow, events: PaymentEventRow[]): Date | null {
  if (e.type !== "declined") return null;
  const paid = Math.max(-Infinity, ...events.filter((x) => x.type === "succeeded" && x.vendor === e.vendor && x.seenAt < e.seenAt).map((x) => x.seenAt.getTime()));
  const run = declineRun(e);
  const first = Math.min(e.seenAt.getTime(), ...events.filter((x) => x.type === "declined" && !isZeroDecline(x) && declineRun(x) === run && x.seenAt.getTime() > paid && x.seenAt <= e.seenAt).map((x) => x.seenAt.getTime()));
  return new Date(first);
}

/**
 * A decline's amount for its level and text: what the merchant tried. A card ledger's decline (LEDGER_DECLINE_PREFIX)
 * not marked `attempted` has none known: null, though a decline stored before `attempted` and not read again still
 * holds the billed $0.00. Any other event's amount as stored (a billing email's first dollar figure).
 */
export const declineAmount = (e: Pick<PaymentEventRow, "type" | "externalId" | "amount" | "attempted">): number | null =>
  e.type === "declined" && e.externalId.startsWith(LEDGER_DECLINE_PREFIX) && e.attempted !== true ? null : e.amount;

/**
 * A payment problem's level. Any event that is not a decline (failed, past due): CRITICAL; callers pass payment problems
 * only. A decline that tried $0.00 (isZeroDecline): OK, a card check. Another decline: CRITICAL at `decline_critical_at`
 * or more (declineAmount: what the merchant tried), or when that amount is unknown, or when the same merchant and card
 * have kept declining for more than `decline_repeat_days`; WARN otherwise. Shared with the dashboard.
 */
export function paymentLevel(e: PaymentEventRow, events: PaymentEventRow[], rule: DeclineRule = DEFAULT_DECLINE_RULE): LevelValue {
  if (e.type !== "declined") return Level.CRITICAL;
  if (isZeroDecline(e)) return Level.OK;
  const amount = declineAmount(e);
  if (amount == null || amount >= rule.decline_critical_at) return Level.CRITICAL;
  const start = declineRunStart(e, events);
  return start && e.seenAt.getTime() - start.getTime() > rule.decline_repeat_days * DAY_MS ? Level.CRITICAL : Level.WARN;
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Free text from a vendor (a merchant descriptor, a billing email, a decline reason) as Slack and Notion may show it: any
 * word with four or more digits in it is left out, so no card number or part of one ("*7319", "x7319", "ending 7319")
 * leaves; null when nothing is left. For the inputs only: the amounts this code writes itself are never screened.
 */
export function outboundWords(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const kept = v.split(/\s+/).filter((w) => (w.match(/\d/g)?.length ?? 0) < 4 && !w.includes("••"));
  return kept.join(" ").replace(/^[\s*#:,.\-]+|[\s*#:,.\-]+$/g, "").trim() || null;
}

/** A payment's vendor as Slack and Notion name it (outboundWords), else "a vendor". */
export const outboundVendor = (v: unknown): string => outboundWords(v) ?? "a vendor";

/** What paymentText says: each field as the evidence holds it. */
export interface PaymentWords {
  vendor: unknown;
  type: string;
  /** The amount to show (declineAmount for a decline), or null for none. */
  amount: number | null;
  reason?: unknown;
  /** A run of declines past the repeat line: the vendor (UTC) day it began; else null. */
  decliningSince?: string | null;
}

/**
 * A payment problem in plain words, the one renderer for the live text and the text messages.ts alertText rebuilds from a
 * stored alert's evidence: the vendor, what happened, the amount (for a decline, what the merchant tried), why and, for a
 * run of declines past the repeat line, since when. It goes to Slack and Notion, so it names no card (last four, name) or
 * holder and quotes no descriptor or email: the vendor and reason are screened (outboundWords), and the rest is ours.
 */
export function paymentText(p: PaymentWords): string {
  const amount = p.amount != null ? ` ${usd(p.amount)}` : "";
  const why = outboundWords(p.reason);
  const run = p.decliningSince ? `. Declining since ${fmtDay(p.decliningSince)}` : "";
  return `${outboundVendor(p.vendor)}: ${p.type.replaceAll("_", " ")}${amount}${why ? ` (${why})` : ""}${run}`;
}

/** The vendor day a run of declines began, when it has gone on past the repeat line; else null. */
function longRunSince(e: PaymentEventRow, start: Date | null, rule: DeclineRule): string | null {
  return start && e.seenAt.getTime() - start.getTime() > rule.decline_repeat_days * DAY_MS ? start.toISOString().slice(0, 10) : null;
}

/**
 * A card check: a decline whose ledger says the merchant tried $0.00 in USD (`attempted`, such as Apple's authorization
 * of a card on file). Not a failed payment: no alert, no part of a run of declines, not a payment problem on the
 * dashboard. Only a known $0.00 tried: an unknown or non-USD amount is not $0, nor is a billed $0 (a decline stored
 * before this release, until it is read again) or a billing email's first dollar figure ("balance $0.00"), none of
 * which is `attempted`. USD is held by `attempted` itself (Brex parseBrexMoney, migration 008's check): this does not
 * check `currency` again. The same rule in SQL: db.ts CARD_CHECK_SQL.
 */
export const isZeroDecline = (e: Pick<PaymentEventRow, "type" | "amount" | "attempted">) => e.type === "declined" && e.attempted === true && e.amount === 0;

/** A payment event's alert scope key: `payment:<connector id>:<event id>` (db.ts paymentScopeParts reads it back). */
export const paymentScopeKey = (e: Pick<PaymentEventRow, "connector" | "externalId">) => `payment:${e.connector}:${e.externalId}`;

/**
 * What an open payment alert's own event says, for its close reason: "card_check" (isZeroDecline), "found" (another
 * event), or "missing" when no event has its scope key (logged, payment_alert_event_missing: it closes as such, never as
 * "resolved"); null for an alert that is not a payment alert. By the event as stored now, found among `events`, which
 * the caller loads by key whatever their age and whether or not payment checks run (db.ts loadPaymentEventsByScope).
 * Never by the alert's evidence: an alert on a card check was opened by a release before `attempted`, so its evidence
 * cannot say the $0.00 was tried.
 */
export function paymentAlertEvent(r: Pick<AlertRow, "check" | "scopeKey">, events: readonly PaymentEventRow[], log?: LogFn): "card_check" | "found" | "missing" | null {
  if (r.check !== "payment_failed") return null;
  const e = events.find((x) => paymentScopeKey(x) === r.scopeKey);
  if (e == null) {
    log?.({ event: "payment_alert_event_missing", key: r.scopeKey });
    return "missing";
  }
  return isZeroDecline(e) ? "card_check" : "found";
}

/**
 * Payment problems and card limit notices seen in the last `keepDays`. One condition per payment problem
 * (paymentProblemKey), not per attempt: it says what the newest attempt says, at the highest level of its attempts, and
 * is open from its oldest attempt in the window. A problem whose attempts are all settled or card checks is gone.
 */
export function paymentConditions(events: PaymentEventRow[], now: Date, rule: DeclineRule = DEFAULT_DECLINE_RULE, keepDays = PAYMENT_KEEP_DAYS): Condition[] {
  const out: Condition[] = [];
  const bad = new Set(["failed", "declined", "past_due"]);
  const problems = new Map<string, PaymentEventRow[]>();
  for (const e of events) {
    if (now.getTime() - e.seenAt.getTime() > keepDays * DAY_MS) continue;
    if (isSettled(e, events) || isZeroDecline(e)) continue;
    if (bad.has(e.type)) {
      const k = paymentProblemKey(e);
      problems.set(k, [...(problems.get(k) ?? []), e]);
    } else if (e.type === "limit_warning") {
      out.push({
        check: "card_limit",
        scope: pointScope(`limit-notice:${e.connector}:${e.externalId}`, `${outboundVendor(e.vendor)} limit notice`),
        level: Level.URGENT,
        text: `${outboundVendor(e.vendor)}: card limit notice`,
        evidence: { vendor: e.vendor },
        since: e.seenAt,
      });
    }
  }
  for (const [problem, attempts] of problems) {
    const byTime = [...attempts].sort((a, b) => a.seenAt.getTime() - b.seenAt.getTime());
    const e = byTime.at(-1)!;
    const start = declineRunStart(e, events);
    const declined = e.type === "declined";
    const longRun = declined ? longRunSince(e, start, rule) : null;
    out.push({
      check: "payment_failed",
      scope: pointScope(paymentScopeKey(e), `${outboundVendor(e.vendor)} payment`),
      level: Math.max(...byTime.map((x) => paymentLevel(x, events, rule))) as LevelValue,
      text: paymentText({ vendor: e.vendor, type: e.type, amount: declined ? declineAmount(e) : e.amount, reason: declined ? e.reason : null, decliningSince: longRun }),
      evidence: {
        vendor: e.vendor,
        type: e.type,
        amount: e.amount,
        // declining_long_since: what the text's "Declining since" says (past the repeat line), so a rebuilt text says it too.
        ...(declined ? { attempted: e.attempted ?? null, reason: e.reason, card: e.card, cardLast4: e.cardLast4, cardholder: e.cardholder, declining_since: start?.toISOString() ?? null, declining_long_since: longRun } : {}),
        problem,
        attempts: byTime.length,
        last_seen: e.seenAt.toISOString(),
      },
      since: byTime[0].seenAt,
      problem,
    });
  }
  return out;
}

/** A card near its limit, as Slack and Notion name it: by its connector, never by the card's name (admin only). */
export const cardScopeLabel = (connector: string) => `a ${connector} card`;

/** A card near its limit in plain words, without the card's name: the dashboard names it, for admins. */
export function cardLimitText(connector: string, e: { limit: number; available: number; used: number }): string {
  return `${cardScopeLabel(connector)} has used ${Math.round(e.used * 100)}% of its $${e.limit.toLocaleString("en-US")} limit ($${e.available.toLocaleString("en-US", { maximumFractionDigits: 2 })} left)`;
}

export function cardConditions(cards: CardRow[], config: SpendConfig, now: Date): Condition[] {
  const k = config.checks.card_limit;
  const out: Condition[] = [];
  for (const c of cards) {
    const used = cardUsedShare(c);
    if (used == null || c.limit == null || c.available == null || used < k.warn_at) continue;
    out.push({
      check: "card_limit",
      scope: pointScope(`card:${c.connector}:${c.externalId}`, cardScopeLabel(c.connector)),
      level: used >= k.urgent_at ? Level.URGENT : Level.WARN,
      text: cardLimitText(c.connector, { limit: c.limit, available: c.available, used }),
      evidence: { limit: c.limit, available: c.available, used },
      since: now,
    });
  }
  return out;
}

/** Sources with no good read for too long, or whose good reads bring no new day any more (freshness.ts noDataSince). */
export function staleConditions(config: SpendConfig, runs: Map<string, RunInfo>, now: Date): Condition[] {
  const k = config.checks.stale_source;
  const out: Condition[] = [];
  for (const conn of config.connectors) {
    if (!conn.enabled) continue;
    const r = runs.get(conn.id);
    if (!r?.lastAttemptAt) continue; // never tried yet: nothing to call stale
    const since = r.lastOkAt ?? null;
    const hours = since ? (now.getTime() - since.getTime()) / 3_600_000 : Infinity;
    const scope = pointScope(`source:${conn.id}`, `${conn.connector.describe.name} (${conn.id})`);
    if (hours < k.lag_factor * conn.everyHours) {
      const quiet = noDataSince(conn, r);
      if (quiet) out.push({ check: "stale_source", scope, level: (quiet.daysOver - 1) * 24 >= k.critical_hours ? Level.CRITICAL : Level.WARN, text: `${conn.id}: ${quiet.text}`, evidence: { noDataSince: quiet.day }, since: now });
      continue;
    }
    out.push({
      check: "stale_source",
      scope,
      level: hours >= k.critical_hours ? Level.CRITICAL : Level.WARN,
      text: `no good read from ${conn.id} for ${Number.isFinite(hours) ? `${hours.toFixed(0)} h` : "ever"}${r.lastError ? `; last error: ${r.lastError}` : ""}`,
      evidence: { hours: Number.isFinite(hours) ? Math.round(hours) : null, lastError: r.lastError },
      since: now,
    });
  }
  return out;
}
