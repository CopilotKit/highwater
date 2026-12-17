import type { SpendConfig } from "./config/index.ts";
import type { RunInfo } from "./db.ts";
import { HOUR_MS } from "./time.ts";

/** No source is expected to be fresher than this, even one read every hour. */
const MIN_LAG_HOURS = 2;

/** One source's freshness: its last good read against its own allowed lag. */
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
}

/**
 * Freshness of every enabled, collecting source: its read interval times the stale-source factor (at
 * least MIN_LAG_HOURS). The one home for "is this source stale", used by /healthz and the dashboard.
 */
export function sourceFreshness(config: SpendConfig, runs: Map<string, RunInfo>, now: Date): SourceFreshness[] {
  return config.connectors
    .filter((c) => c.enabled && c.connector.collect)
    .map((c) => {
      const maxLag = Math.max(c.everyHours * config.checks.stale_source.lag_factor, MIN_LAG_HOURS);
      const r = runs.get(c.id);
      const ageH = r?.lastOkAt ? (now.getTime() - r.lastOkAt.getTime()) / HOUR_MS : null;
      return {
        id: c.id,
        type: c.type,
        ok: ageH != null && ageH <= maxLag,
        okAt: r?.lastOkAt ?? null,
        hoursAgo: ageH == null ? null : Math.round(ageH * 10) / 10,
        maxLagHours: maxLag,
        newestDay: r?.newestDay ?? null,
        lastAttemptAt: r?.lastAttemptAt ?? null,
        lastError: r?.lastError ?? null,
        gaps: r?.gaps ?? null,
      };
    });
}
