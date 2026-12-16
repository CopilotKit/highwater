import { Level, type AlertState, type LevelValue, type StateStore } from "./types.ts";

export interface DedupeDecision {
  send: boolean;
  next: AlertState;
}

/**
 * One message per watch per level, the same rule as the spend alerts (alert review, Dec 16, 2026).
 * - Send when the level goes up from the last level we saw (or on the first level above OK).
 * - Never send again while the level stays the same, however long (no repost; `checks.runway.repeat_hours` is unused).
 * - When the level goes down, send nothing but remember it, so the next rise alerts again.
 */
export function decide(prev: AlertState | null, level: LevelValue, now: Date): DedupeDecision {
  const nowIso = now.toISOString();
  const keep = (sent: boolean): DedupeDecision => ({
    send: sent,
    next: sent
      ? { level, sentLevel: level, sentAt: nowIso }
      : { level, sentLevel: prev?.sentLevel ?? Level.OK, sentAt: prev?.sentAt ?? null },
  });

  if (level === Level.OK) return keep(false);
  if (prev == null) return keep(true);
  if (level > prev.level) return keep(true);
  return keep(false);
}

export const FAILURE_ALERT_AFTER = 3;

/**
 * One WARN per failure streak: due from the third failed run in a row until a WARN has been posted.
 * A WARN whose post failed is not "warned", so the next failed run tries again.
 */
export function failureAlertDue(consecutiveFailures: number, warned: boolean): boolean {
  return consecutiveFailures >= FAILURE_ALERT_AFTER && !warned;
}

/** The failure counters a streak needs. KvState and MemoryState both fit. */
export type FailureStore = Pick<StateStore, "getFailures" | "putFailures">;

/** The "WARN posted" flag lives beside the source's failure counter, as a 0/1 counter. */
const warnedKey = (source: string) => `${source}#warned`;

export interface FailureStreak {
  consecutive: number;
  /** Post the WARN now, then call markFailureWarned once the post worked. */
  warnDue: boolean;
}

/** Count one more failed run for a source. */
export async function recordFailure(state: FailureStore, source: string): Promise<FailureStreak> {
  const consecutive = (await state.getFailures(source)) + 1;
  await state.putFailures(source, consecutive);
  return { consecutive, warnDue: failureAlertDue(consecutive, (await state.getFailures(warnedKey(source))) > 0) };
}

export async function markFailureWarned(state: FailureStore, source: string): Promise<void> {
  await state.putFailures(warnedKey(source), 1);
}

/** A good run ends the streak: reset the counter and the WARN flag. */
export async function clearFailures(state: FailureStore, source: string): Promise<void> {
  await state.putFailures(source, 0);
  await state.putFailures(warnedKey(source), 0);
}
