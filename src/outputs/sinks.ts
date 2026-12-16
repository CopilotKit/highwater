import { createHash } from "node:crypto";
import { ConfigError, type SpendConfig } from "../config/index.ts";
import { errorFields, SafeError } from "../errors.ts";
import { ApiError, fetchWithRetry, sleep as realSleep } from "../http.ts";
import type { FetchLike } from "../types.ts";

/**
 * Text from outside (a key, member, vendor, service or provider name, an error) as Slack mrkdwn shows it: `&`, `<` and
 * `>` escaped (api.slack.com/reference/surfaces/formatting#escaping), so it cannot ping (`<!channel>`), mention
 * (`<@U…>`) or link. Builders escape each outside value they put in a message, never the whole message: the mentions
 * and links highwater means stay.
 */
export function slackEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The last guard, on every message sent: highwater never means a special mention (`<!channel>`, `<!here>`,
 * `<!everyone>`, `<!subteam^…>`), so any `<!…>` in the text is escaped, whichever builder let an outside name through
 * unescaped. User mentions (`<@U…>`) and links are left: highwater sends those on purpose.
 */
export function noBroadcast(text: string): string {
  return text.replace(/<(![^<>]*)>/g, "&lt;$1&gt;");
}

/** A file to post with a message (the digest chart). */
export interface UploadFile {
  name: string;
  title: string;
  bytes: Uint8Array;
}

/**
 * What happened to one message: the channels that got it and the ones that did not. `maybeDelivered`: the request
 * that would have delivered it failed without an answer (a 5xx or a network error), so the channel may have it.
 * Sending it again, or something in its place, could make two messages.
 */
export interface PostResult {
  delivered: string[];
  failed: { channel: string; error: string; maybeDelivered?: true }[];
}

/**
 * Where messages go. Outputs deliver only: they never decide whether a run is live, and they never throw for
 * a channel that failed. The caller reads the result and decides what counts as sent.
 */
export interface Outputs {
  readonly live: boolean;
  post(channels: string[], text: string): Promise<PostResult>;
  /**
   * Whether a file can go to `channel` at all: a bot token is set (webhooks cannot upload). The channel itself is
   * found by name when uploading: a channel the bot is not in fails there, as a failed upload.
   */
  canUpload(channel: string): boolean;
  /** One message in `channel`: the file with `text` as its comment. Never throws for a failed channel. */
  upload(channel: string, file: UploadFile, text: string): Promise<PostResult>;
}

/** Sends a file's bytes to an upload URL Slack gave: the status, and a network error's code when there was no answer. */
export type SendBytes = (url: string, bytes: Uint8Array) => Promise<{ ok: boolean; status: number | null; code?: string }>;

/** What uploads need: a bot token (never logged) and how bytes are sent. */
export interface SlackBot {
  token: string;
  sendBytes: SendBytes;
}

/** SendBytes over the network: one POST, 30 s at most. A network error is status null with its code (never its message, which can carry the URL). */
export const postBytes: SendBytes = async (url, bytes) => {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from(bytes), signal: AbortSignal.timeout(30_000) });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    const { code, name } = errorFields(e);
    return { ok: false, status: null, code: code ?? name ?? "network error" };
  }
};

/** A Slack Web API call that answered ok: false: the method and Slack's error code (such as not_in_channel), never the token. */
class SlackApiError extends SafeError {
  override readonly name = "SlackApiError";
  readonly method: string;
  readonly slackError: string;
  constructor(method: string, slackError: string) {
    super(`slack ${method}: ${slackError}`);
    this.method = method;
    this.slackError = slackError;
  }
}

/** A Slack post that failed: the channel id and HTTP status only, never the webhook URL. */
export class SlackPostError extends SafeError {
  override readonly name = "SlackPostError";
}

/** Logs every message instead of sending it (DRY-RUN). Nothing is delivered. */
export class LogOutputs implements Outputs {
  readonly live = false;
  readonly messages: { channels: string[]; text: string; file?: { name: string; title: string; bytes: number; sha256: string } }[] = [];
  private readonly log: (m: Record<string, unknown>) => void;
  private readonly uploads: boolean;
  /** `uploads`: a live run could upload (a bot token is set), so a dry run shows the same message. */
  constructor(log: (m: Record<string, unknown>) => void, uploads = false) {
    this.log = log;
    this.uploads = uploads;
  }
  canUpload(_channel: string): boolean {
    return this.uploads;
  }
  async upload(channel: string, file: UploadFile, text: string): Promise<PostResult> {
    const f = { name: file.name, title: file.title, bytes: file.bytes.length, sha256: createHash("sha256").update(file.bytes).digest("hex") };
    text = noBroadcast(text);
    this.messages.push({ channels: [channel], text, file: f });
    this.log({ event: "message_not_sent", reason: "dry run", channels: [channel], text, file: f });
    return { delivered: [], failed: [] };
  }
  async post(channels: string[], text: string): Promise<PostResult> {
    text = noBroadcast(text);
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
  /** Pages of users.conversations (200 channels each) read at most to find a channel. */
  static readonly CHANNEL_PAGES = 20;
  readonly live = true;
  private readonly hooks: Map<string, string>;
  private readonly fetchImpl: FetchLike;
  private readonly log: (m: Record<string, unknown>) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  /** For uploads only: a bot token (never logged), and the channel ids found by name (channelId). */
  private readonly bot: SlackBot | null;
  private readonly channelIds = new Map<string, string>();

  constructor(hooks: Map<string, string>, fetchImpl: FetchLike, log: (m: Record<string, unknown>) => void, sleep?: (ms: number) => Promise<void>, bot: SlackBot | null = null) {
    this.bot = bot;
    this.hooks = hooks;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.sleep = sleep ?? realSleep;
  }

  /** Each channel on its own. One channel failing does not stop the others. */
  async post(channels: string[], text: string): Promise<PostResult> {
    const out: PostResult = { delivered: [], failed: [] };
    for (const ch of channels) {
      const err = await this.postOne(ch, noBroadcast(text));
      if (err) out.failed.push({ channel: ch, error: err.message });
      else out.delivered.push(ch);
    }
    return out;
  }

  canUpload(_channel: string): boolean {
    return this.bot != null;
  }

  /**
   * The Slack id of the channel named `channel` (a channel key is the Slack channel's name, without "#"), among the
   * channels the bot is a member of: users.conversations, public and private, read page by page until it is found.
   * Needs channels:read and groups:read. A channel found is kept for the process; a miss is not, so a channel the bot
   * joins later is found by the next upload. A list longer than SlackOutputs.CHANNEL_PAGES pages is not read to the
   * end: that is said, rather than that the bot is in no such channel.
   */
  private async channelId(channel: string, call: (method: string, contentType: string, body: string) => Promise<Record<string, unknown>>): Promise<{ id: string } | { missing: string }> {
    const name = channel.replace(/^#/, "");
    const known = this.channelIds.get(name);
    if (known) return { id: known };
    let cursor = "";
    for (let page = 0; page < SlackOutputs.CHANNEL_PAGES; page++) {
      const got = await call("users.conversations", "application/x-www-form-urlencoded", new URLSearchParams({ types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) }).toString());
      for (const c of Array.isArray(got.channels) ? got.channels : []) {
        if (c && typeof c.id === "string" && typeof c.name === "string") this.channelIds.set(c.name, c.id);
      }
      const id = this.channelIds.get(name);
      if (id) return { id };
      const next = (got.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
      cursor = typeof next === "string" ? next : "";
      if (!cursor) return { missing: "the bot is in no channel of this name" };
    }
    return { missing: `the channel list cut short after ${SlackOutputs.CHANNEL_PAGES} pages, without this channel` };
  }

  /**
   * One message with a file, by Slack's external upload: files.getUploadURLExternal, the bytes to the URL it gives,
   * then files.completeUploadExternal shares the file in the channel with `text` as its comment. Needs a bot token
   * with files:write (and channels:read, groups:read to find the channel by name) whose bot is a member of the
   * channel. The file is never public: only the channel sees it. Logs `slack_upload`.
   *
   * The lookups are retried as a post is (Slack's own errors, HTTP 200 with ok false, are not); the byte upload is one
   * try. files.completeUploadExternal is sent once, never retried: it posts the message, and a retry after a reply
   * that was lost could post it twice. When it fails with no answer from Slack (a 5xx, a network error, a reply that
   * cannot be read), Slack may have shared the file: the channel's failure says maybeDelivered.
   */
  async upload(channel: string, file: UploadFile, text: string): Promise<PostResult> {
    const fail = (reason: string, o: { status?: number | null; error?: string; code?: string; maybeDelivered?: true } = {}): PostResult => {
      const status = o.status ?? null;
      this.log({ event: "slack_upload", channel, ok: false, status, reason, ...(o.error ? { error: o.error } : {}), ...(o.code ? { code: o.code } : {}), ...(o.maybeDelivered ? { maybe_delivered: true } : {}) });
      const msg = `slack upload to ${channel} failed: ${reason}${status != null ? ` (HTTP ${status})` : ""}${o.error ? ` (${o.error})` : ""}${o.code ? ` (${o.code})` : ""}`;
      return { delivered: [], failed: [{ channel, error: new SlackPostError(msg).message, ...(o.maybeDelivered ? { maybeDelivered: true as const } : {}) }] };
    };
    if (!this.bot) return fail("no bot token");
    const started = Date.now();
    const auth = { Authorization: `Bearer ${this.bot.token}` };
    const call = async (method: string, contentType: string, body: string, tries: number = SlackOutputs.TRIES): Promise<Record<string, unknown>> => {
      const res = await fetchWithRetry(this.fetchImpl, "slack", `https://slack.com/api/${method}`, { method: "POST", headers: { ...auth, "Content-Type": contentType }, body, path: method, tries, baseWaitMs: SlackOutputs.BASE_WAIT_MS, sleep: this.sleep, log: this.log });
      const out = (await res.json()) as Record<string, unknown>;
      if (out.ok !== true) throw new SlackApiError(method, typeof out.error === "string" ? out.error : "not ok");
      return out;
    };
    /** A failed call as a failed channel: Slack's error code, else the HTTP status or the network code, else the error class. */
    const failed = (e: unknown, method: string, maybeDelivered?: true): PostResult => {
      if (e instanceof SlackApiError) return fail(e.method, { error: e.slackError });
      if (e instanceof ApiError) return fail(e.path, { status: e.status, ...(e.code ? { code: e.code } : {}), maybeDelivered });
      return fail(method, { code: errorFields(e).name, maybeDelivered });
    };
    let step = "users.conversations";
    try {
      const found = await this.channelId(channel, call);
      if ("missing" in found) return fail(found.missing);
      step = "files.getUploadURLExternal";
      const got = await call(step, "application/x-www-form-urlencoded", new URLSearchParams({ filename: file.name, length: String(file.bytes.length) }).toString());
      const url = typeof got.upload_url === "string" ? got.upload_url : null;
      const fileId = typeof got.file_id === "string" ? got.file_id : null;
      if (!url || !fileId) return fail("files.getUploadURLExternal gave no upload_url or file_id");
      // The upload URL is single use and carries its own grant: the bytes go without the token, and the URL is never logged.
      const sent = await this.bot.sendBytes(url, file.bytes);
      if (!sent.ok) return fail("upload url", { status: sent.status, ...(sent.code ? { code: sent.code } : {}) });
      const share = JSON.stringify({ files: [{ id: fileId, title: file.title }], channel_id: found.id, initial_comment: noBroadcast(text) });
      try {
        await call("files.completeUploadExternal", "application/json; charset=utf-8", share, 1);
      } catch (e) {
        // Slack's own no, or an HTTP 4xx (429 included), shared nothing; anything else may have.
        const refused = e instanceof SlackApiError || (e instanceof ApiError && e.status != null && e.status < 500);
        return failed(e, "files.completeUploadExternal", refused ? undefined : true);
      }
      this.log({ event: "slack_upload", channel, ok: true, bytes: file.bytes.length, ms: Date.now() - started });
      return { delivered: [channel], failed: [] };
    } catch (e) {
      return failed(e, step);
    }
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
export function makeOutputs(config: SpendConfig, live: boolean, env: Record<string, string | undefined>, fetchImpl: FetchLike, log: (m: Record<string, unknown>) => void, sleep?: (ms: number) => Promise<void>, sendBytes?: SendBytes): Outputs {
  const hooks = new Map<string, string>();
  const missing: string[] = [];
  for (const [ch, v] of Object.entries(config.outputs.slack.channels)) {
    const url = env[v.webhook_env]?.trim();
    if (url) hooks.set(ch, url);
    else missing.push(ch);
  }
  // Uploads (the digest chart) need a bot token; the channel is found by its name when uploading.
  const tokenEnv = config.outputs.slack.bot_token_env;
  const token = tokenEnv ? env[tokenEnv]?.trim() : undefined;
  log({ event: "outputs_mode", live, channels_with_webhook: [...hooks.keys()], missing, upload: Boolean(token) });
  if (!live) return new LogOutputs(log, Boolean(token));
  if (missing.length) {
    throw new ConfigError(missing.map((ch) => ({ path: `outputs.slack.channels.${ch}.webhook_env`, message: `live run, but env var ${config.outputs.slack.channels[ch].webhook_env} is not set` })));
  }
  return new SlackOutputs(hooks, fetchImpl, log, sleep, token ? { token, sendBytes: sendBytes ?? postBytes } : null);
}
