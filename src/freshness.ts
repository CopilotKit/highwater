import type { ConnectorConfig, SpendConfig } from "./config/index.ts";
import { RHYTHM_DAYS, type RunInfo } from "./db.ts";
import { fmtDay, HOUR_MS } from "./time.ts";

/** No source is expected to be fresher than this, even one read every hour. */
const MIN_LAG_HOURS = 2;

/** A source read for less than this is new: its own reads do not say yet how late its data normally is. */
const MIN_READ_DAYS = 14;

/** One source's freshness: its last good read against its own allowed lag, and that read's data against its rhythm. */
export interface SourceFreshness {
  id: string;
  type: string;
  ok: boolean;
  okAt: Date | null;
  hoursAgo: number | null;
  maxLagHours: number;
  newestDay: string | null;
  lastAttemptAt: Date | null;
  lastError: string | null;
  /** The parts of the last good read that failed (collector_run.gaps), or null. */
  gaps: string | null;
  /** In words, why a source that is read on time is stale all the same (noDataSince), or null. */
  problem: string | null;
}

/**
 * The one rule for "reads succeed, but the data stopped": the newest day with data and how many days too late the last
 * good read was for it, or null. Only for a metered source that booked every one of the RHYTHM_DAYS before that day and
 * has been read for MIN_READ_DAYS. Its last good read must be further past the newest day than the source's settling
 * days, and than a day more than any good read in that time was. Used by the stale-source alert and sourceFreshness.
 */
export function noDataSince(k: ConnectorConfig, run: RunInfo | undefined): { day: string; daysOver: number; text: string } | null {
  const r = run?.rhythm;
  if (!r || !run.newestDay || k.connector.describe.costType !== "metered" || r.bookedDays < RHYTHM_DAYS || r.readDays < MIN_READ_DAYS) return null;
  const daysOver = r.behindDays - Math.max(k.settleDays, r.worstDays + 1);
  return daysOver > 0 ? { day: run.newestDay, daysOver, text: `the source answers, but has no data since ${fmtDay(run.newestDay)}` } : null;
}

/**
 * Freshness of every enabled, collecting source: its read interval times the stale-source factor (at
 * least MIN_LAG_HOURS), and its data by noDataSince. The one home for "is this source stale", used by /healthz and the
 * dashboard.
 */
export function sourceFreshness(config: SpendConfig, runs: Map<string, RunInfo>, now: Date): SourceFreshness[] {
  return config.connectors
    .filter((c) => c.enabled && c.connector.collect)
    .map((c) => {
      const maxLag = Math.max(c.everyHours * config.checks.stale_source.lag_factor, MIN_LAG_HOURS);
      const r = runs.get(c.id);
      const ageH = r?.lastOkAt ? (now.getTime() - r.lastOkAt.getTime()) / HOUR_MS : null;
      const onTime = ageH != null && ageH <= maxLag;
      const problem = onTime ? (noDataSince(c, r)?.text ?? null) : null;
      return {
        id: c.id,
        type: c.type,
        ok: onTime && !problem,
        okAt: r?.lastOkAt ?? null,
        hoursAgo: ageH == null ? null : Math.round(ageH * 10) / 10,
        maxLagHours: maxLag,
        newestDay: r?.newestDay ?? null,
        lastAttemptAt: r?.lastAttemptAt ?? null,
        lastError: r?.lastError ?? null,
        gaps: r?.gaps ?? null,
        problem,
      };
    });
}
