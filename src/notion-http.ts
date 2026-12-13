import { SafeError } from "./errors.ts";
import { ApiError, fetchWithRetry, sleep as realSleep } from "./http.ts";
import type { FetchLike, LogFn } from "./types.ts";

/** A Notion call that failed. Holds the operation and the last HTTP status (null = network error) only. */
export class NotionError extends SafeError {
  override readonly name = "NotionError";
  readonly status: number | null;
  constructor(op: string, status: number | null) {
    super(`notion ${op} failed${status != null ? ` (HTTP ${status})` : ""}`);
    this.status = status;
  }
}

/** One Notion REST call. `op` is a short name for logs and errors ("query", "update", ...). */
export interface NotionApi {
  call(op: string, method: string, path: string, body?: unknown): Promise<any>;
}

/**
 * The one Notion REST client (API version 2022-06-28), used by collect (alerts, pages) and the runway history.
 * About 3 requests a second. 429, 5xx and network errors are tried 3 times in all through http.ts's one retry
 * loop (Retry-After, else 1 s then 2 s; `http_retry` logged with source "notion"), never sleeping after the
 * last try. The token is sent in a header only and never logged; errors and logs carry the operation and status only.
 */
export class NotionHttp implements NotionApi {
  static readonly VERSION = "2022-06-28";
  static readonly TRIES = 3;
  static readonly BASE_WAIT_MS = 1000;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: LogFn;
  private readonly minGapMs: number;
  private last = 0;

  constructor(token: string, fetchImpl: FetchLike, sleep?: (ms: number) => Promise<void>, log?: LogFn, minGapMs = 350) {
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep ?? realSleep;
    this.log = log ?? (() => {});
    this.minGapMs = minGapMs;
  }

  async call(op: string, method: string, path: string, body?: unknown): Promise<any> {
    // Pace calls (Notion allows about 3 a second); retries inside fetchWithRetry wait their own backoff.
    const gap = this.last + this.minGapMs - Date.now();
    if (gap > 0) await this.sleep(gap);
    this.last = Date.now();
    try {
      const res = await fetchWithRetry(this.fetchImpl, "notion", `https://api.notion.com/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": NotionHttp.VERSION, "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        tries: NotionHttp.TRIES,
        baseWaitMs: NotionHttp.BASE_WAIT_MS,
        sleep: this.sleep,
        log: this.log,
      });
      return await res.json();
    } catch (e) {
      if (e instanceof ApiError) throw new NotionError(op, e.status);
      throw e;
    } finally {
      this.last = Date.now();
    }
  }
}
