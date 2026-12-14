import { addDays } from "../time.ts";
import { Level, type LevelValue } from "../types.ts";
import type { Action, Episode, Scope } from "./checks.ts";
import type { Condition } from "./evaluate.ts";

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
}

export type Notice = "opened" | "raised" | "still critical" | "closed";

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
  /** Today in the configured time zone, for "once a day" repeats. */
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

/** Why a trend or point alert that nothing produces any more is closed. */
function vanishedReason(r: AlertRow, i: PlanInput): string {
  const event = r.check === "payment_failed" ? i.paymentEvent(r) : null;
  if (event === "card_check") return ZERO_DECLINE_NOT_FAILED;
  if (event === "missing") return PAYMENT_EVENT_MISSING;
  if (POINT_CHECKS.has(r.check)) return "resolved";
  if (r.check === "month_pace" && r.evidence.billing == null) return MONTH_PACE_REPLACED;
  const trend = r.check === "spike" || r.check === "week_over_week" ? i.trendScope(r.scopeKey) : null;
  if (trend === "skipped") return TREND_SKIPS_BILLED;
  if (trend === "unresolved") return SCOPE_UNREGISTERED;
  return "corrected by vendor";
}

/**
 * Decide each alert's new state and whether to tell people. Rules (spec section 8):
 * post when an alert opens, again when its level rises, daily while critical unless acknowledged,
 * and once when it closes. "Announced" means a live post reached people (sentLevel above OK): an alert
 * never announced (history, dry run, a failed post) says "opened" while it is recent and stays quiet
 * otherwise; it never "rises" and never posts CLOSED. A person's close or re-baseline stands.
 */
export function planAlerts(i: PlanInput): PlannedAlert[] {
  const byKey = new Map(i.existing.map((r) => [r.alertKey, r]));
  const out: PlannedAlert[] = [];
  const seen = new Set<string>();
  const cutoff = addDays(i.todayVendor, -i.notifyWindowDays);

  const decide = (prev: AlertRow | undefined, row: AlertRow, recent: boolean, stillFlagging: boolean, fromNewSource = false): { notice: Notice | null; reason: string } => {
    const wasOpen = prev != null && isOpen(prev.state);
    const announced = wasOpen && prev.sentLevel > Level.OK;
    if (!isOpen(row.state)) {
      if (prev && decidedByPerson(prev)) return { notice: null, reason: "a person's decision stands" };
      if (!wasOpen) return { notice: null, reason: prev ? "still closed" : "recorded quietly (closed in history)" };
      return announced ? { notice: "closed", reason: `closed: ${row.closeReason ?? ""}` } : { notice: null, reason: `closed quietly (never announced): ${row.closeReason ?? ""}` };
    }
    if (!announced && i.quiet?.has(row.alertKey)) return { notice: null, reason: "open at go-live (in the go-live summary)" };
    if (!announced && i.quietNewSource?.has(row.alertKey)) return { notice: null, reason: "history of a new source (recorded quietly)" };
    if (!announced && fromNewSource) return { notice: null, reason: "history of a new source (recorded quietly, Notion only)" };
    if (!announced || !prev) return recent ? { notice: "opened", reason: wasOpen ? "never announced; recent" : prev ? "reopened" : "new" } : { notice: null, reason: "recorded quietly (outside the notify window)" };
    if (row.peakLevel > prev.sentLevel) return { notice: "raised", reason: "level rose" };
    if (row.level === Level.CRITICAL && row.state === "open" && prev.lastSentDay !== i.todayLocal && stillFlagging) return { notice: "still critical", reason: "still critical on a new day" };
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
    const d = decide(prev, row, recent, e.lastFlaggedOn >= addDays(i.todayVendor, -1), fromNewSource);
    out.push({ row, isNew: !prev, notice: d.notice, episode: e, condition: null, from: prev?.state ?? null, reason: d.reason, ...(fromNewSource ? { quietNewSource: true } : {}) });
  }

  for (const c of i.conditions) {
    const mine = i.existing.filter((r) => r.check === c.check && r.scopeKey === c.scope.key);
    const live = mine.find((r) => isOpen(r.state));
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
      scopeKey: c.scope.key,
      scopeLabel: c.scope.label,
      level: c.level,
      peakLevel: Math.max(c.level, live?.peakLevel ?? Level.OK) as LevelValue,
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
    const d = decide(prev, row, true, true);
    out.push({ row, isNew: !prev, notice: d.notice, episode: null, condition: c, from: prev?.state ?? null, reason: d.reason });
  }

  // Open alerts nothing produced any more: the vendor corrected the data, or the condition cleared.
  for (const r of i.existing) {
    if (seen.has(r.alertKey) || !isOpen(r.state)) continue;
    const reason = vanishedReason(r, i);
    const row: AlertRow = { ...r, state: "closed", closedOn: i.todayVendor, closeReason: reason };
    const d = decide(r, row, true, false);
    out.push({ row, isNew: false, notice: d.notice, episode: null, condition: null, from: r.state, reason: d.reason });
  }
  return out;
}
