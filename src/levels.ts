import { defaultChecks, type ChecksConfig } from "./config/index.ts";
import { burnPerDay, hoursLeft, hoursUntil } from "./forecast.ts";
import { HOUR_MS } from "./time.ts";
import { Level, type Evaluation, type LevelValue, type Reason, type Watch } from "./types.ts";

/** Runway thresholds come from config `checks.runway`; these are the defaults. */
const DEFAULTS = defaultChecks().runway;

/**
 * A key younger than this has too little history for a 24 h vs 7 day spike ratio, from any provider: spend in its first
 * hours passes the history check, and the 7 day average is a day or so of spend spread over 7 days.
 */
const YOUNG_KEY_MS = 48 * HOUR_MS;
/** A creation time at most this far in the future is clock skew (a young key); further ahead it is bad data (an old key). */
const CREATED_SKEW_MS = 5 * 60 * 1000;

/** True for a key made under 48 h ago (`createdAt`). An unknown creation time counts as an old key. */
export function isYoungKey(w: Pick<Watch, "kind" | "createdAt">, now: Date): boolean {
  if (w.kind !== "key" || w.createdAt == null) return false;
  const age = now.getTime() - w.createdAt.getTime();
  return age >= -CREATED_SKEW_MS && age < YOUNG_KEY_MS;
}

/** Spend after a key was disabled at or under this is not news: a rounding remainder, not a leak. */
export const DISABLED_SPEND_FLOOR_USD = 0.01;

/**
 * Spend after a disabled key's `disabledAt`, from the best data the watch carries. null = unknown (no alert):
 * - hourly buckets: the sum of buckets that start at or after `disabledAt`. The bucket the disable falls in is left out,
 *   since it mixes spend from before.
 * - a cumulative usage counter: its rise since highwater first saw the key disabled (a counter that went down is unknown).
 * - only 24 h and 7 day totals: the 24 h spend, once the key has been disabled for at least 24 h, so the whole window
 *   is after the disable. Until then: unknown.
 */
export function spendSinceDisabled(w: Watch, now: Date): number | null {
  if (!w.disabled || w.disabledAt == null) return null;
  const since = w.disabledAt.getTime();
  if (!Number.isFinite(since)) return null;
  if (w.hourlySpend) return w.hourlySpend.reduce((sum, b) => (b.startMs >= since ? sum + b.usd : sum), 0);
  if (w.usageUsd != null && w.usageAtDisabledUsd != null && w.usageUsd >= w.usageAtDisabledUsd) return w.usageUsd - w.usageAtDisabledUsd;
  if (w.spend24hUsd != null && now.getTime() - since >= 24 * HOUR_MS) return w.spend24hUsd;
  return null;
}

function fmtPct(p: number): string {
  return `${Math.round(p * 100)}%`;
}

function fmtHours(h: number): string {
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;
}

/** Pick a level for one watch. Pure: no I/O. */
export function evaluate(w: Watch, now: Date, t: ChecksConfig["runway"] = DEFAULTS): Evaluation {
  const T = { warnPct: t.warn_used, urgentPct: t.urgent_used, warnHours: t.warn_hours, urgentHours: t.urgent_hours, criticalHours: t.critical_hours, warnSpikeX: t.warn_spike_factor, urgentSpikeX: t.urgent_spike_factor, spikeFloorUsd: t.spike_floor_usd, urgentSpikeUsd: t.urgent_spike_usd, criticalBalanceUsd: t.critical_balance_usd };
  const reasons: Reason[] = [];
  // Runway reasons (time to empty, percent of limit used) are the ones a reset can undo.
  const runway: Reason[] = [];
  const add = (level: LevelValue, text: string) => reasons.push({ level, text });
  const addRunway = (level: LevelValue, text: string) => {
    const r = { level, text };
    reasons.push(r);
    runway.push(r);
  };

  const burn = burnPerDay(w.spend24hUsd, w.spend7dUsd);
  const left = hoursLeft(w.remainingUsd, burn);
  const pct =
    w.kind !== "balance" && w.limitUsd != null && w.limitUsd > 0 && w.remainingUsd != null
      ? (w.limitUsd - w.remainingUsd) / w.limitUsd
      : null;
  const hit = w.remainingUsd != null && w.remainingUsd <= 0;
  // A disabled key matters only if it still spends after it was disabled: spend from before the disable (the reason it
  // was turned off, or old use) is not news. Providers rarely give a disabled time, so this needs `disabledAt` (the
  // provider's, or highwater's first sighting: disabled-keys.ts); without it, no alert.
  const afterDisable = spendSinceDisabled(w, now);
  const leaking = afterDisable != null && afterDisable > DISABLED_SPEND_FLOOR_USD;
  if (leaking) {
    const spent = w.unit === "credits" ? `${Math.round(afterDisable).toLocaleString("en-US")} credits` : `$${afterDisable.toFixed(2)}`;
    const ago = fmtHours((now.getTime() - w.disabledAt!.getTime()) / HOUR_MS);
    const from = w.disabledAtFrom === "first_seen" ? "first seen disabled" : "disabled";
    add(Level.CRITICAL, `key is disabled but spent ${spent} since it was ${from} ${ago} ago`);
  }

  if (hit) {
    if (w.enforced) add(Level.CRITICAL, w.kind === "balance" ? "balance is used up" : "limit reached, requests are blocked");
    else add(Level.URGENT, "alert-only limit passed (requests still work)");
  }

  // A prepaid balance is judged by time to empty, like every other runway: with spend known, the runway hour thresholds
  // below decide its level, whatever the dollar amount. The dollar floor (`critical_balance_usd`) is only a fallback
  // for a balance with no spend to forecast from (unknown, or none at all), and then at most WARN. A used-up balance
  // is CRITICAL above (`hit`).
  const burnKnown = burn != null && burn > 0;
  if (w.kind === "balance" && !burnKnown && w.remainingUsd != null && w.remainingUsd > 0 && w.remainingUsd < T.criticalBalanceUsd) {
    add(Level.WARN, `balance under $${T.criticalBalanceUsd}, no spend to forecast from`);
  }

  if (left != null && left > 0) {
    if (left < T.criticalHours) addRunway(Level.CRITICAL, `empty in ${fmtHours(left)} (< ${T.criticalHours} h)`);
    else if (left < T.urgentHours) addRunway(Level.URGENT, `empty in ${fmtHours(left)} (< ${T.urgentHours} h)`);
    else if (left < T.warnHours) addRunway(Level.WARN, `empty in ${fmtHours(left)} (< ${fmtHours(T.warnHours)})`);
  }

  if (pct != null && !hit) {
    if (pct >= T.urgentPct) addRunway(Level.URGENT, `${fmtPct(pct)} of limit used`);
    else if (pct >= T.warnPct) addRunway(Level.WARN, `${fmtPct(pct)} of limit used`);
  }

  // Spike rules apply to single keys only.
  if (w.kind === "key" && w.spend24hUsd != null) {
    const avg = w.spend7dUsd != null ? w.spend7dUsd / 7 : null;
    if (w.spend24hUsd > T.urgentSpikeUsd) add(Level.URGENT, `$${w.spend24hUsd.toFixed(0)} in 24 h (> $${T.urgentSpikeUsd} on one key)`);
    // A ratio needs history and real money: some spend before the last 24 h (else 24 h is the whole 7 days and the
    // ratio is ~7x by construction), and 24 h at least `spike_floor_usd` over the daily average (else it is pennies).
    const prior = w.spend7dUsd != null ? w.spend7dUsd - w.spend24hUsd : 0;
    // And a key under 48 h old (isYoungKey) has no ratio at all: its first hours are not history.
    if (isYoungKey(w, now)) reasons.push({ level: Level.OK, text: "key is under 48 h old: no spike ratio" });
    else if (avg != null && avg > 0 && prior > 0 && w.spend24hUsd - avg >= T.spikeFloorUsd) {
      const x = w.spend24hUsd / avg;
      if (x > T.urgentSpikeX) add(Level.URGENT, `24 h spend is ${x.toFixed(1)}x the 7 day average`);
      else if (x > T.warnSpikeX) add(Level.WARN, `24 h spend is ${x.toFixed(1)}x the 7 day average`);
    }
  }

  const max = (rs: Reason[]) => rs.reduce<LevelValue>((m, r) => (r.level > m ? r.level : m), Level.OK);
  let level = max(reasons);

  // If the limit resets before it would run dry, it will not run dry: lower the runway reasons by one level.
  // Spikes, a disabled key still spending and a used-up limit stay as they are: a reset does not undo them.
  const resetBeforeEmpty =
    w.resetAt != null && left != null && left > 0 && !hit && !leaking && hoursUntil(w.resetAt, now) < left;
  const runwayLevel = max(runway);
  if (resetBeforeEmpty && runwayLevel > Level.OK) {
    level = Math.max(max(reasons.filter((r) => !runway.includes(r))), runwayLevel - 1) as LevelValue;
    reasons.push({ level: Level.OK, text: `limit resets in ${fmtHours(hoursUntil(w.resetAt!, now))}, before it runs dry: runway level lowered by one` });
  }

  if (burn == null && w.remainingUsd != null) reasons.push({ level: Level.OK, text: "no spend data: cannot forecast time to empty" });
  if (w.remainingUsd == null && w.limitUsd != null) reasons.push({ level: Level.OK, text: "remaining amount unknown" });

  return { watch: w, level, reasons, burnPerDayUsd: burn, hoursLeft: left, pctUsed: pct, resetBeforeEmpty };
}

export { fmtHours, fmtPct };
