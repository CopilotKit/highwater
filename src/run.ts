import { platformLimits, type Config } from "./ai-config.ts";
import { clearFailures, decide, markFailureWarned, recordFailure } from "./dedupe.ts";
import { errorDetail, safeError } from "./errors.ts";
import { writeHistory, type HistoryResult, type HistoryStore } from "./history.ts";
import { evaluate } from "./levels.ts";
import { monitoredConnectors } from "./connectors/registry.ts";
import type { MonitorResult } from "./connectors/types.ts";
import { digestDue, formatAlert, formatDigest, formatFailure, formatLeaderboard, leaderboardDue, type ProviderStatus } from "./slack.ts";
import { localParts, reachedLocal } from "./time.ts";
import { LEVEL_NAMES, type Evaluation, type FetchLike, type MessageSink, type Platform, type SlackMessage, type StateStore } from "./types.ts";

/** A provider's key, or the env var that should hold it but is not set (an enabled connector: a failure). */
export type ProviderKey = string | { missingEnv: string };

/** Provider keys by connector type. Absent or null = no enabled connector ("not configured"): skipped, not a failure. */
export type ProviderSecrets = Record<string, ProviderKey | null>;

export interface RunDeps {
  now: Date;
  fetchImpl: FetchLike;
  secrets: ProviderSecrets;
  config: Config;
  state: StateStore;
  sink: MessageSink;
  /** Notion daily history. null = not configured (skipped). */
  history?: HistoryStore | null;
  log?: (msg: Record<string, unknown>) => void;
  /** Waits between HTTP retries of the provider reads. Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
}

/** History waits for every configured provider; from this local hour it writes what it has. */
export const HISTORY_PARTIAL_AFTER_HOUR = 21;

export interface RunResult {
  evaluations: Evaluation[];
  status: ProviderStatus[];
  alertsSent: number;
  digestSent: boolean;
  leaderboardSent: boolean;
  history: HistoryResult | null;
  /** true = at least one real provider was read and every Slack post worked. Ping the heartbeat. */
  good: boolean;
}

class MissingKeyError extends Error {
  constructor(envName: string) {
    super(`key env var ${envName} is not set`);
    this.name = "MissingKeyError";
  }
}

export async function runOnce(deps: RunDeps): Promise<RunResult> {
  const { now, fetchImpl, secrets, config, state, sink } = deps;
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep;

  // Every connector with a runway monitor (registry order). A stub monitor runs only when its connector is enabled,
  // and never counts as a read.
  const collectors = monitoredConnectors()
    .map((c) => ({ platform: c.describe.type as Platform, key: secrets[c.describe.type] ?? null, monitor: c.monitor! }))
    .filter((c) => c.key != null || !c.monitor.stub);
  log({ event: "runway_monitors", monitors: collectors.map((c) => `${c.platform}:${c.key == null ? "not configured" : c.monitor.stub ? "stub" : "configured"}`) });

  const status: ProviderStatus[] = [];
  const results: MonitorResult[] = [];
  const failureWarns: { source: string; message: SlackMessage }[] = [];
  let readOk = 0;
  let postFailures = 0;

  /** Post one message. A failed post is logged and counted; it never stops the run. */
  const post = async (what: string, message: SlackMessage): Promise<boolean> => {
    try {
      await sink.post(message);
      return true;
    } catch (e) {
      postFailures++;
      log({ event: `${what}_post_failed`, error: safeError(e), ...errorDetail(e) });
      return false;
    }
  };

  for (const c of collectors) {
    if (c.key == null) {
      status.push({ platform: c.platform, state: "not configured", consecutiveFailures: 0 });
      continue;
    }
    const started = Date.now();
    try {
      if (typeof c.key !== "string") throw new MissingKeyError(c.key.missingEnv);
      const r = await c.monitor.run({ apiKey: c.key, now, fetchImpl, owners: config.owners, limits: platformLimits(config.limits, c.platform), state, log, sleep });
      results.push(r);
      await clearFailures(state, c.platform);
      status.push({ platform: c.platform, state: c.monitor.stub ? "stub" : "ok", consecutiveFailures: 0 });
      log({ event: "provider_read", platform: c.platform, watches: r.watches.length, ms: Date.now() - started, ...(c.monitor.stub ? { stub: true } : {}) });
      if (!c.monitor.stub) readOk++;
    } catch (e) {
      const error = e instanceof MissingKeyError ? e.message : safeError(e);
      const streak = await recordFailure(state, c.platform);
      status.push({ platform: c.platform, state: "failed", consecutiveFailures: streak.consecutive });
      log({ event: "provider_failed", platform: c.platform, consecutive: streak.consecutive, ms: Date.now() - started, error, ...(e instanceof MissingKeyError ? {} : errorDetail(e)) });
      if (streak.warnDue) failureWarns.push({ source: c.platform, message: formatFailure(c.platform, streak.consecutive, error) });
    }
  }

  const evaluations = results.flatMap((r) => r.watches).map((w) => evaluate(w, now, config.runway));

  let alertsSent = 0;
  let digestSent = false;
  let leaderboardSent = false;
  let history: HistoryResult | null = null;
  try {
    for (const f of failureWarns) {
      if (await post("failure_warn", f.message)) {
        await markFailureWarned(state, f.source);
        alertsSent++;
      }
    }
    for (const e of evaluations) {
      const prev = await state.getAlert(e.watch.id);
      const d = decide(prev, e.level, now, config.runway.repeat_hours);
      const from = LEVEL_NAMES[prev?.level ?? 0];
      // Post first, then save: if Slack fails, the state is not saved and the next run tries again.
      const sent = d.send && (await post("alert", formatAlert(e, config.owners, config.timeZone)));
      if (sent) alertsSent++;
      if (d.send && !sent) {
        log({ event: "watch_level", id: e.watch.id, from, to: LEVEL_NAMES[e.level], sent: false });
        continue;
      }
      if (d.send || prev == null || prev.level !== d.next.level) await state.putAlert(e.watch.id, d.next);
      if (sent || from !== LEVEL_NAMES[e.level]) log({ event: "watch_level", id: e.watch.id, from, to: LEVEL_NAMES[e.level], sent });
    }

    const { date, hour } = localParts(now, config.timeZone);
    if (readOk > 0 && digestDue(now, await state.getMarker(`digest#${date}`), config.timeZone, config.digestAt)) {
      if (await post("digest", formatDigest(evaluations, status, config, now))) {
        await state.putMarker(`digest#${date}`);
        digestSent = true;
      }
    }

    if (readOk > 0 && leaderboardDue(now, await state.getMarker(`leaderboard#${date}`), config.timeZone, config.digestAt, config.weeklyOn)) {
      if (await post("leaderboard", formatLeaderboard(evaluations, now, config.timeZone))) {
        await state.putMarker(`leaderboard#${date}`);
        leaderboardSent = true;
      }
    }

    // Daily history to Notion, once per local day from the digest time. A Notion problem never blocks alerts:
    // it is logged, retried next hour, and from 3 failed runs in a row posts one WARN.
    const allOk = status.every((s) => s.state !== "failed");
    if (deps.history && readOk > 0 && reachedLocal(now, config.timeZone, config.digestAt) && (allOk || hour >= HISTORY_PARTIAL_AFTER_HOUR) && !(await state.getMarker(`history#${date}`))) {
      try {
        history = await writeHistory(deps.history, evaluations, date);
        await state.putMarker(`history#${date}`);
        await clearFailures(state, "notion");
      } catch (e) {
        const streak = await recordFailure(state, "notion");
        log({ event: "history_failed", consecutive: streak.consecutive, error: safeError(e), ...errorDetail(e) });
        if (streak.warnDue) {
          const warn = {
            text: `*WARN*: Notion history write failed ${streak.consecutive} runs in a row\nLast error: ${safeError(e)}\nAlerts still work. Check the Notion token and that the database is shared with the integration.`,
          };
          if (await post("notion_warn", warn)) {
            await markFailureWarned(state, "notion");
            alertsSent++;
          }
        }
      }
    }
  } finally {
    // Always keep the hourly snapshots: tomorrow's 24 h spend is computed from them.
    for (const r of results) for (const s of r.snapshots) await state.putSnapshot(s.watchId, s.hourIso, s.snap);
  }

  const counts: Record<string, number> = {};
  for (const e of evaluations) counts[LEVEL_NAMES[e.level]] = (counts[LEVEL_NAMES[e.level]] ?? 0) + 1;
  log({ event: "run_done", watches: evaluations.length, levels: counts, alertsSent, postFailures, digestSent, leaderboardSent, history, providers: status.map((s) => `${s.platform}:${s.state}`) });

  return { evaluations, status, alertsSent, digestSent, leaderboardSent, history, good: readOk > 0 && postFailures === 0 };
}
