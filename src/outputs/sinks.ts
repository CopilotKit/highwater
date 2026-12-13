import { ConfigError, type SpendConfig } from "../config/index.ts";
import { SafeError } from "../errors.ts";
import { ApiError, fetchWithRetry, sleep as realSleep } from "../http.ts";
import type { FetchLike } from "../types.ts";

/** What happened to one message: the channels that got it and the ones that did not. */
export interface PostResult {
  delivered: string[];
  failed: { channel: string; error: string }[];
}

/**
 * Where messages go. Outputs deliver only: they never decide whether a run is live, and they never throw for
 * a channel that failed. The caller reads the result and decides what counts as sent.
 */
export interface Outputs {
  readonly live: boolean;
  post(channels: string[], text: string): Promise<PostResult>;
}

/** A Slack post that failed: the channel id and HTTP status only, never the webhook URL. */
export class SlackPostError extends SafeError {
  override readonly name = "SlackPostError";
}

/** Logs every message instead of sending it (DRY-RUN). Nothing is delivered. */
export class LogOutputs implements Outputs {
  readonly live = false;
  readonly messages: { channels: string[]; text: string }[] = [];
  private readonly log: (m: Record<string, unknown>) => void;
  constructor(log: (m: Record<string, unknown>) => void) {
    this.log = log;
  }
  async post(channels: string[], text: string): Promise<PostResult> {
    this.messages.push({ channels, text });
    this.log({ event: "message_not_sent", reason: "dry run", channels, text });
    return { delivered: [], failed: [] };
  }
}

/**
 * Slack incoming webhooks, one per configured channel. Webhook URLs are secrets and are never logged: logs and
 * errors name the channel only. Each post goes through http.ts's one retry loop (429, 5xx and network errors,
 * 3 tries, Retry-After else 1 s then 2 s; `http_retry` logged with source "slack").
 */
export class SlackOutputs implements Outputs {
  static readonly TRIES = 3;
  static readonly BASE_WAIT_MS = 1000;
  readonly live = true;
  private readonly hooks: Map<string, string>;
  private readonly fetchImpl: FetchLike;
  private readonly log: (m: Record<string, unknown>) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(hooks: Map<string, string>, fetchImpl: FetchLike, log: (m: Record<string, unknown>) => void, sleep?: (ms: number) => Promise<void>) {
    this.hooks = hooks;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.sleep = sleep ?? realSleep;
  }

  /** Each channel on its own. One channel failing does not stop the others. */
  async post(channels: string[], text: string): Promise<PostResult> {
    const out: PostResult = { delivered: [], failed: [] };
    for (const ch of channels) {
      const err = await this.postOne(ch, text);
      if (err) out.failed.push({ channel: ch, error: err.message });
      else out.delivered.push(ch);
    }
    return out;
  }

  private async postOne(ch: string, text: string): Promise<SlackPostError | null> {
    const url = this.hooks.get(ch);
    if (!url) {
      this.log({ event: "slack_post", channel: ch, ok: false, status: null, reason: "no webhook" });
      return new SlackPostError(`slack channel ${ch} has no webhook`);
    }
    const started = Date.now();
    try {
      const res = await fetchWithRetry(this.fetchImpl, "slack", url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        tries: SlackOutputs.TRIES,
        baseWaitMs: SlackOutputs.BASE_WAIT_MS,
        path: `channel ${ch}`, // the webhook path is the secret
        sleep: this.sleep,
        log: this.log,
      });
      this.log({ event: "slack_post", channel: ch, ok: true, status: res.status, ms: Date.now() - started });
      return null;
    } catch (e) {
      const status = e instanceof ApiError ? e.status : null;
      this.log({ event: "slack_post", channel: ch, ok: false, status, ms: Date.now() - started, ...(e instanceof ApiError && e.code ? { code: e.code } : {}) });
      return new SlackPostError(`slack post to ${ch} failed${status != null ? ` (HTTP ${status})` : ""}`);
    }
  }
}

/**
 * The outputs for a run. `live` is the caller's decision; this only builds the sink for it and reports it.
 * A live run whose config names a Slack channel without its webhook env var is refused: posting to the
 * other channels and logging the rest would look delivered when it is not.
 */
export function makeOutputs(config: SpendConfig, live: boolean, env: Record<string, string | undefined>, fetchImpl: FetchLike, log: (m: Record<string, unknown>) => void, sleep?: (ms: number) => Promise<void>): Outputs {
  const hooks = new Map<string, string>();
  const missing: string[] = [];
  for (const [ch, v] of Object.entries(config.outputs.slack.channels)) {
    const url = env[v.webhook_env]?.trim();
    if (url) hooks.set(ch, url);
    else missing.push(ch);
  }
  log({ event: "outputs_mode", live, channels_with_webhook: [...hooks.keys()], missing });
  if (!live) return new LogOutputs(log);
  if (missing.length) {
    throw new ConfigError(missing.map((ch) => ({ path: `outputs.slack.channels.${ch}.webhook_env`, message: `live run, but env var ${config.outputs.slack.channels[ch].webhook_env} is not set` })));
  }
  return new SlackOutputs(hooks, fetchImpl, log, sleep);
}
