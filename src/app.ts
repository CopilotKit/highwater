import { aiConnectors, aiMonitorConfig, platformLimits } from "./ai-config.ts";
import { connectorSecrets, usesNotion, type SpendConfig } from "./config/index.ts";
import { errorDetail, safeError } from "./errors.ts";
import { MemoryHistoryStore, NotionHttpStore, type HistoryStore } from "./history.ts";
import { defaultFetch } from "./http.ts";
import { NotionHttp } from "./notion-http.ts";
import { SlackOutputs } from "./outputs/sinks.ts";
import { withDisabledSince } from "./disabled-keys.ts";
import { evaluate } from "./levels.ts";
import { MissingKeyError, runOnce, runwayMonitors, type ProviderSecrets, type RunResult } from "./run.ts";
import { CaptureSink, ChannelSink, formatAiKeysLine } from "./slack.ts";
import { KvState, ReadOnlyKV, type KvLike } from "./state.ts";
import type { Evaluation, FetchLike, Platform, StateStore } from "./types.ts";

type Log = (m: Record<string, unknown>) => void;
type Env = Record<string, string | undefined>;

/**
 * The AI key runway monitor (hours left on each key, balance and budget). Host-neutral: the caller
 * supplies secrets, a state store and the validated config, then calls runApp once per hour.
 */
export interface AppSecrets {
  /** Provider keys by connector type (openai, openrouter, anthropic). */
  providers: ProviderSecrets;
  slackWebhook: string | null;
  heartbeatUrl: string | null;
  notionToken: string | null;
}

export interface AppOptions {
  now: Date;
  secrets: AppSecrets;
  state: StateStore;
  config: SpendConfig;
  notionDatabaseId: string | null;
  /** Print Slack messages and Notion rows instead of sending them; skip the heartbeat. */
  dryRun: boolean;
  fetchImpl?: FetchLike;
  /** Waits between HTTP retries (providers, Slack, Notion). Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  log: Log;
}

export type HeartbeatResult = "sent" | "failed" | "skipped";

export interface AppSummary {
  good: boolean;
  alertsSent: number;
  historyRows: number;
  heartbeat: HeartbeatResult;
}

/**
 * Dead-man switch, for collect and runway: ping only at the end of a good, live run. No ping for a while
 * means the heartbeat service alerts. A ping that fails is logged; it never fails the run.
 */
export async function pingHeartbeat(o: { url: string | null; good: boolean; live: boolean; fetchImpl: FetchLike; log: Log }): Promise<HeartbeatResult> {
  if (!o.good || !o.live || !o.url) {
    o.log({ event: "heartbeat_skipped", good: o.good, configured: Boolean(o.url), live: o.live });
    return "skipped";
  }
  try {
    const res = await o.fetchImpl(o.url, { method: "GET" });
    o.log({ event: "heartbeat", ok: res.ok, status: res.status });
    return res.ok ? "sent" : "failed";
  } catch (e) {
    // The URL is a secret and the raw error can carry it: log the error name and code, never the message.
    const { code } = errorDetail(e);
    o.log({ event: "heartbeat_failed", error: e instanceof Error ? e.name : "unknown error", ...(code != null ? { code } : {}) });
    return "failed";
  }
}

/** The heartbeat URL the config names, or null. */
export function heartbeatUrl(config: SpendConfig, env: Env): string | null {
  return config.outputs.heartbeat.url_env ? env[config.outputs.heartbeat.url_env]?.trim() || null : null;
}

/**
 * The start-of-run decisions, for the log: live or dry run and why, which connectors run, and which
 * outputs are set. Env var names and set/unset only, never values.
 */
export function runStart(cmd: string, config: SpendConfig, env: Env, live: boolean): Record<string, unknown> {
  // Same order as isLive: HIGHWATER_DRY_RUN wins, then alerts.live, then HIGHWATER_LIVE.
  const liveSource = env.HIGHWATER_DRY_RUN === "true" ? "env" : config.alerts.live ? "config" : env.HIGHWATER_LIVE === "true" ? "env" : "default";
  const notion = Boolean(env[config.outputs.notion.token_env]?.trim()) && usesNotion(config);
  return {
    event: "run_start",
    cmd,
    live,
    live_source: liveSource,
    connectors_enabled: config.connectors.filter((k) => k.enabled).map((k) => k.id),
    outputs: live ? "slack" : "log",
    notion: live && notion ? "on" : "off",
    heartbeat: heartbeatUrl(config, env) ? "set" : "unset",
  };
}

export async function runApp(o: AppOptions): Promise<AppSummary> {
  const fetchImpl = o.fetchImpl ?? defaultFetch;
  if (!o.secrets.slackWebhook && !o.dryRun) throw new Error("Slack webhook is not set: cannot alert");

  const config = aiMonitorConfig(o.config);
  const capture = new CaptureSink();
  const channel = o.config.alerts.default_route ?? "default";
  const sink = o.dryRun ? capture : new ChannelSink(new SlackOutputs(new Map([[channel, o.secrets.slackWebhook!]]), fetchImpl, o.log, o.sleep), channel);

  const notionReady = Boolean(o.secrets.notionToken && o.notionDatabaseId);
  const dryHistory = new MemoryHistoryStore();
  let history: HistoryStore | null = null;
  if (o.dryRun) history = dryHistory;
  else if (notionReady) history = new NotionHttpStore({ api: new NotionHttp(o.secrets.notionToken!, fetchImpl, o.sleep, o.log), databaseId: o.notionDatabaseId! });

  const result: RunResult = await runOnce({
    now: o.now,
    fetchImpl,
    secrets: o.secrets.providers,
    config,
    state: o.state,
    sink,
    history,
    log: o.log,
    sleep: o.sleep,
  });

  if (o.dryRun) {
    for (const m of capture.messages) o.log({ event: "dry_run_message", text: m.text });
    for (const op of dryHistory.ops) o.log({ event: "dry_run_history_row", op: op.op, row: op.row });
  }

  const heartbeat = await pingHeartbeat({ url: o.secrets.heartbeatUrl, good: result.good, live: !o.dryRun, fetchImpl, log: o.log });

  return {
    good: result.good,
    alertsSent: result.alertsSent,
    historyRows: result.history ? result.history.created + result.history.updated : 0,
    heartbeat,
  };
}

/**
 * Secrets for the runway monitor, read from the env vars the config names. One provider per enabled AI
 * connector, keyed by type. An enabled connector whose key env var is unset is reported as missing (a
 * failure), not as "not configured".
 */
export function runwaySecrets(config: SpendConfig, env: Env): AppSecrets {
  const providers: ProviderSecrets = {};
  for (const k of aiConnectors(config)) {
    const option = k.connector.describe.credentials.find((c) => c.required)?.option;
    if (!option) continue;
    providers[k.type] = connectorSecrets(k, env)[option] ?? { missingEnv: k.auth[option] ?? option };
  }
  const webhookEnv = config.alerts.default_route ? config.outputs.slack.channels[config.alerts.default_route]?.webhook_env : undefined;
  return {
    providers,
    slackWebhook: webhookEnv ? env[webhookEnv]?.trim() || null : null,
    heartbeatUrl: heartbeatUrl(config, env),
    notionToken: env[config.outputs.notion.token_env]?.trim() || null,
  };
}

export interface RunwayOptions {
  config: SpendConfig;
  env: Env;
  /** The kv table (Postgres in production). A dry run reads it and never writes to it. */
  kv: KvLike;
  live: boolean;
  now: Date;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  log: Log;
}

/** One runway run from the config and env: builds the secrets and the state store, then runs runApp. */
export function runRunway(o: RunwayOptions): Promise<AppSummary> {
  o.log(runStart("runway", o.config, o.env, o.live));
  return runApp({
    now: o.now,
    secrets: runwaySecrets(o.config, o.env),
    state: new KvState(o.live ? o.kv : new ReadOnlyKV(o.kv), () => o.now),
    config: o.config,
    notionDatabaseId: o.config.outputs.notion.history_database_id,
    dryRun: !o.live,
    fetchImpl: o.fetchImpl,
    sleep: o.sleep,
    log: o.log,
  });
}

/**
 * The daily spend digest's AI keys line, for collect's digestLines hook: each runway monitor read once, read only
 * (its state store is a ReadOnlyKV: no snapshot, failure or alert level is written), then formatAiKeysLine. No line
 * when no AI connector is enabled. A provider that cannot be read (its key env var not set, or a failed read) is
 * logged as `ai_keys_provider_failed` with the cause, and the line keeps the other providers' keys and names it as
 * not read, without the error text.
 */
export async function aiKeysDigestLines(o: Omit<RunwayOptions, "live">): Promise<string[]> {
  const config = aiMonitorConfig(o.config);
  const state = new KvState(new ReadOnlyKV(o.kv), () => o.now);
  const evals: Evaluation[] = [];
  const unread: Platform[] = [];
  for (const c of runwayMonitors(runwaySecrets(o.config, o.env).providers)) {
    if (c.key == null || c.monitor.stub) continue;
    try {
      if (typeof c.key !== "string") throw new MissingKeyError(c.key.missingEnv);
      const r = await c.monitor.run({ apiKey: c.key, now: o.now, fetchImpl: o.fetchImpl ?? defaultFetch, owners: config.owners, limits: platformLimits(config.limits, c.platform), state, log: o.log, sleep: o.sleep });
      evals.push(...(await withDisabledSince(r.watches, state, o.now)).map((w) => evaluate(w, o.now, config.runway)));
    } catch (e) {
      unread.push(c.platform);
      o.log({ event: "ai_keys_provider_failed", platform: c.platform, error: safeError(e), ...errorDetail(e) });
    }
  }
  const line = formatAiKeysLine(evals, unread);
  return line ? [line] : [];
}
