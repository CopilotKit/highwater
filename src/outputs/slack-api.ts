import { SLACK_USER_ID } from "../config/index.ts";
import { SafeError } from "../errors.ts";
import { ApiError, fetchWithRetry, sleep as realSleep } from "../http.ts";
import type { FetchLike } from "../types.ts";

/** A Slack Web API call that failed: the method and Slack's error code or the HTTP status, never the token or the body. */
export class SlackCallError extends SafeError {
  override readonly name = "SlackCallError";
  readonly method: string;
  constructor(method: string, why: string) {
    super(`slack ${method}: ${why}`);
    this.method = method;
  }
}

/**
 * The Slack Web API with the bot token (never logged), for the finance reviewers' DMs (personal-review.ts):
 * users.lookupByEmail (users:read.email), conversations.open (im:write) and chat.postMessage (chat:write). Each call
 * goes through http.ts's retry loop, but chat.postMessage is sent once: a retry after a lost reply could post twice.
 */
export class SlackApi {
  static readonly TRIES = 3;
  static readonly BASE_WAIT_MS = 1000;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly log: (m: Record<string, unknown>) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(token: string, fetchImpl: FetchLike, log: (m: Record<string, unknown>) => void, sleep?: (ms: number) => Promise<void>) {
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.sleep = sleep ?? realSleep;
  }

  /** One call. Throws a SlackCallError when Slack answers ok: false or the request fails. */
  async call(method: string, args: Record<string, unknown>, o: { form?: boolean; tries?: number } = {}): Promise<Record<string, unknown>> {
    const body = o.form ? new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(args);
    const contentType = o.form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8";
    let out: Record<string, unknown>;
    try {
      const res = await fetchWithRetry(this.fetchImpl, "slack", `https://slack.com/api/${method}`, { method: "POST", headers: { Authorization: `Bearer ${this.token}`, "Content-Type": contentType }, body, path: method, tries: o.tries ?? SlackApi.TRIES, baseWaitMs: SlackApi.BASE_WAIT_MS, sleep: this.sleep, log: this.log });
      out = (await res.json()) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof ApiError) throw new SlackCallError(method, e.status != null ? `HTTP ${e.status}` : (e.code ?? "network error"));
      throw new SlackCallError(method, "unreadable reply");
    }
    if (out?.ok !== true) throw new SlackCallError(method, typeof out?.error === "string" ? out.error : "not ok");
    return out;
  }

  /** The Slack user id of the member with this email (users.lookupByEmail), or null when there is none. */
  async userIdByEmail(email: string): Promise<string | null> {
    try {
      const out = await this.call("users.lookupByEmail", { email }, { form: true });
      const user = out.user as { id?: unknown } | undefined;
      return typeof user?.id === "string" ? user.id : null;
    } catch (e) {
      if (e instanceof SlackCallError && e.message.endsWith(": users_not_found")) return null;
      throw e;
    }
  }

  /**
   * The one-to-one DM channel between the bot and one user (conversations.open). Refuses anything but a single user id
   * (a comma list would open a group DM) and any channel Slack returns that is not a one-to-one IM (is_im, D...).
   */
  async openDm(userId: string): Promise<string> {
    if (!SLACK_USER_ID.test(userId)) throw new SlackCallError("conversations.open", "refused: not one Slack user id");
    // return_im: without it Slack answers only the channel id, with no is_im to check.
    const out = await this.call("conversations.open", { users: userId, return_im: true });
    const channel = out.channel as { id?: unknown; is_im?: unknown } | undefined;
    if (typeof channel?.id !== "string") throw new SlackCallError("conversations.open", "no channel id");
    if (channel.is_im !== true || !/^D[A-Z0-9]+$/.test(channel.id)) throw new SlackCallError("conversations.open", "refused: not a one-to-one DM");
    return channel.id;
  }

  /** One message (chat.postMessage), sent once. */
  async postMessage(channel: string, text: string, blocks: unknown[]): Promise<void> {
    await this.call("chat.postMessage", { channel, text, blocks, unfurl_links: false, unfurl_media: false }, { tries: 1 });
  }
}
