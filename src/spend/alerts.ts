import { addDays } from "../time.ts";
import { Level, type LevelValue } from "../types.ts";
import type { Action, Episode, Scope } from "./checks.ts";
import type { PaymentEventRow } from "../db.ts";
import type { Condition } from "./evaluate.ts";
import { DIGEST_ONLY_CHECKS } from "./notices.ts";

export type AlertState = "open" | "acknowledged" | "closed" | "re-baselined";

export interface AlertRow {
  id: number | null;
  alertKey: string;
  check: string;
  scopeKey: string;
  scopeLabel: string;
  level: LevelValue;
  peakLevel: LevelValue;
  /** Highest level people were actually told about (a live post). OK = never announced. */
  sentLevel: LevelValue;
  state: AlertState;
  openedOn: string;
  lastFlaggedOn: string;
  closedOn: string | null;
  closeReason: string | null;
  actionOn: string | null;
  actionBy: string | null;
  evidence: Record<string, unknown>;
  owner: string | null;
  notionPageId: string | null;
  lastSentDay: string | null;
  /**
   * When the run that planned this alert's digest notice ran (notices.ts: "opened" on a digest-only check, "closed" on
   * any other), else null: the digest lists what runs noticed since the last digest (messages.ts digestNoticeLines).
   * Loaded from the store and written only by alert-store.ts markNoticed: never planned here, never saved by saveAlert.
   */
  noticedAt?: Date | null;
}

/** A CRITICAL alert posts (and cc's) when it opens or its level rises: there is no nightly "still critical" repeat. */
export type Notice = "opened" | "raised" | "closed";

export interface PlannedAlert {
  row: AlertRow;
  isNew: boolean;
  notice: Notice | null;
  episode: Episode | null;
  condition: Condition | null;
  /** The stored state before this run (null for a new alert), for the transition log. */
  from: AlertState | null;
  /** Why the row has its state and notice, in a few words, for the transition log. */
  reason: string;
  /** Open history of a source read for the first time after go-live: recorded (Notion shows it), never posted. */
  quietNewSource?: boolean;
}

/** Paying an account we can't see (spend/unseen.ts): a card funds a vendor account highwater cannot read. */
export const UNSEEN_CHECK = "unseen_account";

/**
 * Checks on a condition true right now (evaluate.ts, unseen.ts), not on a spend series: never trend alerts, and not
 * spend anomalies on the dashboard. The one list; the dashboard reads it too.
 */
export const POINT_CHECKS: ReadonlySet<string> = new Set(["payment_failed", "card_limit", "stale_source", UNSEEN_CHECK]);
const HUMAN = new Set<AlertState>(["closed", "re-baselined"]);

/**
 * One payment problem, the key of its one alert: a decline by the same merchant on the same card (a run of declines,
 * evaluate.ts declineRunStart), a failed or past due payment by its vendor and type. Every attempt updates that alert.
 */
export const paymentProblemKey = (e: Pick<PaymentEventRow, "connector" | "vendor" | "type" | "card" | "cardLast4">): string =>
  e.type === "declined" ? `${e.connector}|${e.vendor}|${e.cardLast4 ?? e.card ?? ""}` : `${e.connector}|${e.vendor}|${e.type}`;

/**
 * How long a payment problem stays open with no new attempt (evaluate.ts paymentConditions). Then it closes as
 * PAYMENT_AGED_OUT, quietly, never as "resolved". A payment alert that vanishes sooner closes as "resolved": a later
 * successful payment settled it. With payment checks turned off (config checks.payment.enabled), it closes as
 * PAYMENT_CHECKS_OFF instead.
 */
export const PAYMENT_KEEP_DAYS = 7;

/**
 * The payment problem of a stored payment alert: from its evidence (`problem`, recorded since one alert per problem), or
 * for an alert opened per event by an earlier release, from the event fields its evidence holds and its scope key's
 * connector (`payment:<connector>:<event id>`). Null for any other alert, or when its evidence cannot say.
 */
export function paymentProblemOf(r: Pick<AlertRow, "check" | "scopeKey" | "evidence">): string | null {
  if (r.check !== "payment_failed") return null;
  const ev = r.evidence;
  if (typeof ev.problem === "string") return ev.problem;
  const connector = /^payment:([^:]+):/.exec(r.scopeKey)?.[1];
  if (!connector || typeof ev.vendor !== "string" || typeof ev.type !== "string") return null;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return paymentProblemKey({ connector, vendor: ev.vendor, type: ev.type, card: str(ev.card), cardLast4: str(ev.cardLast4) });
}

/** Open or acknowledged: still an alert people should see. */
export const isOpen = (s: AlertState) => s === "open" || s === "acknowledged";

/**
 * Closed or re-baselined by a person (not by the collector). recordAction stores the decision itself as the
 * close reason; an acknowledgement also sets actionBy, so actionBy alone would make the collector's later
 * close of an acknowledged alert look like a person's (alert-store.ts recordAction uses the same rule).
 */
const decidedByPerson = (r: AlertRow) => HUMAN.has(r.state) && r.actionBy != null && r.closeReason === r.state;

/** Scope keys of trend alerts still open, so evaluateTrends keeps checking them (TrendInput.keep). */
export function openScopeKeys(rows: AlertRow[]): Set<string> {
  return new Set(rows.filter((r) => isOpen(r.state) && !POINT_CHECKS.has(r.check)).map((r) => r.scopeKey));
}

/** Actions people took, for the replay: re-baselined or closed, keyed by `check|scope`. */
export function actionsFrom(rows: AlertRow[]): Map<string, Action[]> {
  const out = new Map<string, Action[]>();
  for (const r of rows) {
    if (!r.actionOn || !decidedByPerson(r)) continue;
    const k = `${r.check}|${r.scopeKey}`;
    out.set(k, [...(out.get(k) ?? []), { day: r.actionOn, action: r.state as Action["action"] }]);
  }
  return out;
}

/**
 * What to do with the State a person set on the alert's Notion row. `record`: the decision to store
 * (recordAction), or null. `overwrite`: write our state to Notion, because ours stands.
 * A person can acknowledge, close or re-baseline an open alert, or change one of their own decisions
 * between closed and re-baselined. They cannot reopen an alert (setting Open is ignored), and an
 * alert the collector closed stays closed whatever Notion says.
 */
export function reconcileHuman(notionState: AlertState | null, row: AlertRow): { record: AlertState | null; overwrite: boolean } {
  let record: AlertState | null = null;
  if (notionState && notionState !== row.state && notionState !== "open") {
    if (isOpen(row.state) || (decidedByPerson(row) && HUMAN.has(notionState))) record = notionState;
  }
  return { record, overwrite: record == null && notionState !== row.state };
}

export interface PlanInput {
  existing: AlertRow[];
  episodes: Episode[];
  conditions: Condition[];
  /** Today in the vendor's billing days (UTC days for every built-in connector). */
  todayVendor: string;
  /** Today in the configured time zone: an open condition's last flagged day, and when a payment problem aged out. */
  todayLocal: string;
  notifyWindowDays: number;
  localDayOf: (d: Date) => string;
  /** Keys of the alerts already open at go-live: the go-live summary covered them, so they never post "opened". */
  quiet?: ReadonlySet<string>;
  /**
   * The scopes fed by a source read for the first time in this run (after go-live). The alerts its history opens are
   * recorded quietly (the Notion Alerts database shows them), so adding a source never floods Slack with its past.
   */
  newSource?: (scope: Scope) => boolean;
  /** Keys of alerts recorded quietly as a new source's history on an earlier run: they stay quiet. */
  quietNewSource?: ReadonlySet<string>;
  /**
   * How spike and week over week treat a scope (evaluate.ts trendScope), for the close reason: "skipped" on the service
   * and contributor scopes of card and invoice billed services, "unresolved" on a key that names no registered service.
   */
  trendScope: (scopeKey: string) => "checked" | "skipped" | "unresolved";
  /**
   * What an open payment alert's own event says (evaluate.ts paymentAlertEvent), for the close reason: a card check, found,
   * or missing (no stored event has its key); null for any other alert.
   */
  paymentEvent: (r: AlertRow) => "card_check" | "found" | "missing" | null;
  /**
   * Whether payment checks run (config checks.payment.enabled; true when left out). Off, nothing produces a payment
   * alert, so an open one closes as PAYMENT_CHECKS_OFF, never as "resolved".
   */
  paymentChecks?: boolean;
}

function evidenceOf(e: Episode): Record<string, unknown> {
  const first = e.days[0];
  const last = e.days.at(-1)!;
  return { first, last, baseline: e.baseline, flaggedDays: e.days.length, ...(e.billing ? { billing: e.billing } : {}) };
}

/**
 * Close reason of an open month pace alert made before month pace knew how a service is billed (no `billing` in its
 * evidence): it extrapolated card and invoice charges, and first-of-month fees, across the month.
 */
export const MONTH_PACE_REPLACED = "month pace no longer extrapolates monthly bills or first-of-month fees";

/**
 * Close reason of an open spike or week-over-week alert on a service or contributor scope of a card or invoice billed
 * service: those two checks skip them now. Not for month pace or budgets, which still check them.
 */
export const TREND_SKIPS_BILLED = "spike and week over week no longer check card or invoice billed services";

/**
 * Close reason of an open spike or week-over-week alert whose service or contributor key names no registered service:
 * nothing can say whether the vendor corrected anything, so it does not say so.
 */
export const SCOPE_UNREGISTERED = "its service is no longer registered";

/** Close reason of an open alert on a decline that tried $0.00 (a card check): a decline of nothing is not a failed payment. */
export const ZERO_DECLINE_NOT_FAILED = "a $0.00 card decline is not a failed payment";

/**
 * Close reason of an open payment alert whose event is no longer stored: nothing can say whether it was resolved, so it
 * does not say so.
 */
export const PAYMENT_EVENT_MISSING = "its payment event is no longer stored";

/**
 * Close reason of a payment alert whose problem had no new attempt for PAYMENT_KEEP_DAYS: nothing says it was fixed, so
 * it does not say "resolved", and it closes quietly (no CLOSED post).
 */
export const PAYMENT_AGED_OUT = `no new attempt for ${PAYMENT_KEEP_DAYS} days; not known to be fixed`;

/**
 * Close reason of a second open alert on one payment problem (opened per event by an earlier release): the problem's
 * one alert carries it from now on. Closes quietly. Only payment problems merge: a decline by card and merchant, a
 * failed or past due payment by vendor and type, so the words name neither a card nor a merchant.
 */
export const PAYMENT_MERGED = "merged into the one alert for this payment problem";

/**
 * Close reason of an open alert that payment checks made (a payment problem, or a card limit notice read from the
 * payment events), once payment checks are turned off (config checks.payment.enabled): nothing says it was fixed, so
 * it does not say "resolved", and it closes quietly.
 */
export const PAYMENT_CHECKS_OFF = "payment checks are turned off";

/** Closes that post nothing, even for an announced alert: none says the problem is fixed. */
export const QUIET_CLOSES: ReadonlySet<string> = new Set([PAYMENT_AGED_OUT, PAYMENT_MERGED, PAYMENT_CHECKS_OFF]);

/** An alert payment checks make (evaluate.ts paymentConditions): a payment problem, or a card limit notice. */
const fromPaymentChecks = (r: Pick<AlertRow, "check" | "scopeKey">) => r.check === "payment_failed" || r.scopeKey.startsWith("limit-notice:");

/**
 * Whether a payment alert that nothing produces any more aged out: its newest attempt (evidence `last_seen`, else the
 * day it opened, for an alert opened per event or a last_seen that is not a time) is PAYMENT_KEEP_DAYS - 1 or more
 * local days ago. paymentConditions drops an attempt after PAYMENT_KEEP_DAYS x 24 hours, which across the fall-back
 * hour can be one local day fewer than PAYMENT_KEEP_DAYS: counting one day less, an attempt that left the window always
 * reads as aged out, never as "resolved". The reverse can happen: a problem a successful payment settled within its
 * last two days reads as aged out, and closes quietly as not known to be fixed.
 */
function agedOut(r: AlertRow, i: PlanInput): boolean {
  const seen = typeof r.evidence.last_seen === "string" ? new Date(r.evidence.last_seen) : null;
  const last = seen && !Number.isNaN(seen.getTime()) ? i.localDayOf(seen) : r.openedOn;
  return last <= addDays(i.todayLocal, -(PAYMENT_KEEP_DAYS - 1));
}

/**
 * Why a trend or point alert that nothing produces any more is closed. With payment checks off, an alert they made
 * closes as PAYMENT_CHECKS_OFF (one an earlier release opened on a card check still says so). A payment alert of one
 * problem (evidence `problem`) is decided by its problem: aged out (agedOut, by the problem's newest attempt), else
 * resolved (a later successful payment settled it), whatever became of the event it opened on: it keeps that event's
 * scope key, and the event may be gone. An alert an earlier release opened per event (no `problem`) is decided by its
 * own event: a card check, then aged out, then its event no longer stored, else resolved.
 */
function vanishedReason(r: AlertRow, i: PlanInput, paymentEvent: PlanInput["paymentEvent"]): string {
  if (r.check === "payment_failed") {
    const event = typeof r.evidence.problem === "string" ? null : paymentEvent(r);
    if (event === "card_check") return ZERO_DECLINE_NOT_FAILED;
    if (i.paymentChecks === false) return PAYMENT_CHECKS_OFF;
    if (agedOut(r, i)) return PAYMENT_AGED_OUT;
    if (event === "missing") return PAYMENT_EVENT_MISSING;
    return "resolved";
  }
  if (i.paymentChecks === false && fromPaymentChecks(r)) return PAYMENT_CHECKS_OFF;
  if (POINT_CHECKS.has(r.check)) return "resolved";
  if (r.check === "month_pace" && r.evidence.billing == null) return MONTH_PACE_REPLACED;
  const trend = r.check === "spike" || r.check === "week_over_week" ? i.trendScope(r.scopeKey) : null;
  if (trend === "skipped") return TREND_SKIPS_BILLED;
  if (trend === "unresolved") return SCOPE_UNREGISTERED;
  return "corrected by vendor";
}

/**
 * Decide each alert's new state and its notice (spec section 8). planAlerts only decides the notice; notices.ts
 * decides where it goes (CLOSED and the digest-only checks go to the daily digest, never a post of their own).
 * "opened" when an alert opens, "raised" when its level rises (never again only because it is still open: no daily
 * repeat), and "closed" once when an announced alert closes, except for the closes in QUIET_CLOSES. "Announced" means
 * a live post reached people (sentLevel above OK): an alert never announced (history, dry run, a failed post) says
 * "opened" while it is recent, so a failed post is retried, and stays quiet otherwise; it never "rises" and never
 * says "closed". A digest-only check is never posted, so never announced: it says "opened" on the run that opens it,
 * not again on every run. A person's close or re-baseline stands.
 */
export function planAlerts(i: PlanInput): PlannedAlert[] {
  const byKey = new Map(i.existing.map((r) => [r.alertKey, r]));
  const out: PlannedAlert[] = [];
  const seen = new Set<string>();
  const cutoff = addDays(i.todayVendor, -i.notifyWindowDays);
  // Each alert's own event, asked once: the matching below and the close reason both ask, and a missing one is logged.
  const events = new Map<string, ReturnType<PlanInput["paymentEvent"]>>();
  const paymentEvent = (r: AlertRow) => {
    if (!events.has(r.alertKey)) events.set(r.alertKey, i.paymentEvent(r));
    return events.get(r.alertKey) ?? null;
  };
  // An alert an earlier release opened per event on a $0.00 card check: same card and merchant, but not the problem.
  const cardCheck = (r: AlertRow) => typeof r.evidence.problem !== "string" && paymentEvent(r) === "card_check";

  const decide = (prev: AlertRow | undefined, row: AlertRow, recent: boolean, fromNewSource = false): { notice: Notice | null; reason: string } => {
    const wasOpen = prev != null && isOpen(prev.state);
    const announced = wasOpen && prev.sentLevel > Level.OK;
    if (!isOpen(row.state)) {
      if (prev && decidedByPerson(prev)) return { notice: null, reason: "a person's decision stands" };
      if (!wasOpen) return { notice: null, reason: prev ? "still closed" : "recorded quietly (closed in history)" };
      if (QUIET_CLOSES.has(row.closeReason ?? "")) return { notice: null, reason: `closed quietly: ${row.closeReason}` };
      return announced ? { notice: "closed", reason: `closed: ${row.closeReason ?? ""}` } : { notice: null, reason: `closed quietly (never announced): ${row.closeReason ?? ""}` };
    }
    if (!announced && i.quiet?.has(row.alertKey)) return { notice: null, reason: "open at go-live (in the go-live summary)" };
    if (!announced && i.quietNewSource?.has(row.alertKey)) return { notice: null, reason: "history of a new source (recorded quietly)" };
    if (!announced && fromNewSource) return { notice: null, reason: "history of a new source (recorded quietly, Notion only)" };
    if (!announced && wasOpen && DIGEST_ONLY_CHECKS.has(row.check)) return { notice: null, reason: "digest only; already open" };
    if (!announced || !prev) return recent ? { notice: "opened", reason: wasOpen ? "never announced; recent" : prev ? "reopened" : "new" } : { notice: null, reason: "recorded quietly (outside the notify window)" };
    if (row.peakLevel > prev.sentLevel) return { notice: "raised", reason: "level rose" };
    return { notice: null, reason: "unchanged" };
  };

  for (const e of i.episodes) {
    const key = `${e.check}|${e.scope.key}|${e.openedOn}`;
    seen.add(key);
    const prev = byKey.get(key);
    // A person's decision stands.
    const keepHuman = prev != null && decidedByPerson(prev);
    const state: AlertState = keepHuman ? prev.state : e.closedOn ? "closed" : prev?.state === "acknowledged" ? "acknowledged" : "open";
    const row: AlertRow = {
      id: prev?.id ?? null,
      alertKey: key,
      check: e.check,
      scopeKey: e.scope.key,
      scopeLabel: e.scope.label,
      level: e.level,
      peakLevel: e.peakLevel,
      sentLevel: prev?.sentLevel ?? Level.OK,
      state,
      openedOn: e.openedOn,
      lastFlaggedOn: e.lastFlaggedOn,
      closedOn: keepHuman ? prev.closedOn : e.closedOn,
      closeReason: keepHuman ? prev.closeReason : e.closeReason,
      actionOn: prev?.actionOn ?? null,
      actionBy: prev?.actionBy ?? null,
      evidence: evidenceOf(e),
      owner: e.scope.owner,
      notionPageId: prev?.notionPageId ?? null,
      lastSentDay: prev?.lastSentDay ?? null,
    };
    const recent = e.lastFlaggedOn >= cutoff;
    const fromNewSource = !prev && isOpen(row.state) && (i.newSource?.(e.scope) ?? false);
    const d = decide(prev, row, recent, fromNewSource);
    out.push({ row, isNew: !prev, notice: d.notice, episode: e, condition: null, from: prev?.state ?? null, reason: d.reason, ...(fromNewSource ? { quietNewSource: true } : {}) });
  }

  for (const c of i.conditions) {
    // A payment problem has one alert (Condition.problem): its alerts are those of the same problem, whatever event opened
    // them, but never a card check's. An alert another condition already planned is not this one's.
    const mine = i.existing.filter(
      (r) => r.check === c.check && !seen.has(r.alertKey) && (r.scopeKey === c.scope.key || (c.problem != null && paymentProblemOf(r) === c.problem && !cardCheck(r))),
    );
    const open = mine.filter((r) => isOpen(r.state));
    // A payment problem: the one that people were told most about, then the oldest, carries it; any other open one
    // (opened per event) merges in. Any other condition keeps its first open alert and merges nothing.
    if (c.problem != null) open.sort((a, b) => b.sentLevel - a.sentLevel || a.openedOn.localeCompare(b.openedOn) || (a.id ?? 0) - (b.id ?? 0));
    const [live, ...extra] = c.problem != null ? open : open.slice(0, 1);
    for (const r of extra) {
      seen.add(r.alertKey);
      const row: AlertRow = { ...r, state: "closed", closedOn: i.todayVendor, closeReason: PAYMENT_MERGED };
      const d = decide(r, row, true);
      out.push({ row, isNew: false, notice: d.notice, episode: null, condition: null, from: r.state, reason: d.reason });
    }
    const openedOn = live?.openedOn ?? i.localDayOf(c.since);
    const key = live?.alertKey ?? `${c.check}|${c.scope.key}|${openedOn}`;
    // A person closed it and the condition has been there since (or it is the same event): the decision stands.
    const people = live ? [] : mine.filter(decidedByPerson);
    const decided = people.find((r) => r.alertKey === key) ?? people.find((r) => r.lastFlaggedOn >= addDays(i.todayLocal, -1));
    if (decided) {
      seen.add(decided.alertKey);
      const row: AlertRow = { ...decided, level: c.level, lastFlaggedOn: i.todayLocal, evidence: { text: c.text, ...c.evidence } };
      out.push({ row, isNew: false, notice: null, episode: null, condition: c, from: decided.state, reason: "a person's decision stands; condition still present" });
      continue;
    }
    seen.add(key);
    const prev = live ?? byKey.get(key);
    const row: AlertRow = {
      id: prev?.id ?? null,
      alertKey: key,
      check: c.check,
      // Stored once (alert-store.ts saveAlert): a later attempt of the problem keeps the scope key it opened with.
      scopeKey: live?.scopeKey ?? c.scope.key,
      scopeLabel: c.scope.label,
      level: c.level,
      peakLevel: Math.max(c.level, live?.peakLevel ?? Level.OK, ...extra.map((r) => r.peakLevel)) as LevelValue,
      sentLevel: prev?.sentLevel ?? Level.OK,
      state: live?.state ?? "open",
      openedOn,
      lastFlaggedOn: i.todayLocal,
      closedOn: null,
      closeReason: null,
      actionOn: live?.actionOn ?? null,
      actionBy: live?.actionBy ?? null,
      evidence: { text: c.text, ...c.evidence },
      owner: c.scope.owner,
      notionPageId: prev?.notionPageId ?? null,
      lastSentDay: prev?.lastSentDay ?? null,
    };
    const d = decide(prev, row, true);
    out.push({ row, isNew: !prev, notice: d.notice, episode: null, condition: c, from: prev?.state ?? null, reason: d.reason });
  }

  // Open alerts nothing produced any more: the vendor corrected the data, or the condition cleared.
  for (const r of i.existing) {
    if (seen.has(r.alertKey) || !isOpen(r.state)) continue;
    const reason = vanishedReason(r, i, paymentEvent);
    const row: AlertRow = { ...r, state: "closed", closedOn: i.todayVendor, closeReason: reason };
    const d = decide(r, row, true);
    out.push({ row, isNew: false, notice: d.notice, episode: null, condition: null, from: r.state, reason: d.reason });
  }
  return out;
}
