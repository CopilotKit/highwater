import { SafeError } from "./errors.ts";
import type { FetchLike, LogFn } from "./types.ts";

/** HTTP failure. Holds the status and path only: never the response body, headers or query, so its message is safe to log and post. */
export class ApiError extends SafeError {
  override readonly name = "ApiError";
  readonly platform: string;
  readonly status: number | null;
  readonly path: string;
  /** Network error code (e.g. ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT) when there was no response. */
  readonly code: string | null;
  constructor(platform: string, path: string, status: number | null, cause?: string, code: string | null = null) {
    super(`${platform} ${path} failed${status != null ? ` (HTTP ${status})` : ""}${cause ? `: ${cause}` : ""}`);
    this.platform = platform;
    this.status = status;
    this.path = path;
    this.code = code;
  }
}

/** How to retry one request: on 429, 5xx and network errors only. */
export interface RetryOptions {
  /** Tries in total. At least 1. Default 2. */
  tries?: number;
  /** Logs `http_retry` before each wait. */
  log?: LogFn;
  /** Waits between tries. Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  /** First backoff wait when there is no Retry-After; it doubles each retry. Default 500 ms. */
  baseWaitMs?: number;
  /** What to call the path in logs and errors, when the URL path itself is a secret (a Slack webhook). */
  path?: string;
}

export interface RequestOptions extends RetryOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

const BASE_WAIT_MS = 500;
/**
 * Where a 429 says how long to wait: Retry-After, else Azure Cost Management's own headers (it throttles per client
 * type, scope and tenant, and sends no Retry-After).
 */
const RETRY_AFTER_HEADERS = [
  "retry-after",
  "x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after",
  "x-ms-ratelimit-microsoft.costmanagement-entity-retry-after",
  "x-ms-ratelimit-microsoft.costmanagement-tenant-retry-after",
  "x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after",
];
const MAX_WAIT_MS = 30_000;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Wait before retry number `attempt` (1 = the first retry). Retry-After (seconds or an HTTP date)
 * wins when present; otherwise exponential backoff from `baseMs` (500 ms). Capped at 30 s.
 */
export function retryWaitMs(attempt: number, retryAfter: string | null | undefined, nowMs: number = Date.now(), baseMs: number = BASE_WAIT_MS): number {
  const ra = retryAfter?.trim();
  if (ra) {
    const secs = Number(ra);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(ra) - nowMs;
    if (Number.isFinite(ms)) return Math.min(MAX_WAIT_MS, Math.max(0, Math.round(ms)));
  }
  return Math.min(MAX_WAIT_MS, baseMs * 2 ** (attempt - 1));
}

/** A safe network cause: the error name and its code (undici puts it on `cause`). Never the message, which can hold the URL. */
function networkCause(e: unknown): { cause: string; code: string | null } {
  if (!(e instanceof Error)) return { cause: "network error", code: null };
  const c = (e as { code?: unknown; cause?: { code?: unknown } }).cause?.code ?? (e as { code?: unknown }).code;
  const code = typeof c === "string" ? c : null;
  return { cause: code ? `${e.name} ${code}` : e.name, code };
}

type FetchResponse = Awaited<ReturnType<FetchLike>>;

/**
 * The one retry loop: send a request, retrying 429, 5xx and network errors with backoff (Retry-After wins).
 * Returns the first 2xx response. Any other final outcome throws an ApiError with the source, path and
 * status only. Every HTTP client here (connectors, Notion, Slack) goes through this.
 */
export async function fetchWithRetry(fetchImpl: FetchLike, source: string, url: string, o: RequestOptions = {}): Promise<FetchResponse> {
  const path = o.path ?? new URL(url).pathname;
  const tries = Math.max(1, Math.floor(o.tries ?? 2));
  const wait = o.sleep ?? sleep;
  let lastErr = new ApiError(source, path, null, "no request made");
  for (let attempt = 0; attempt < tries; attempt++) {
    let retryAfter: string | null = null;
    try {
      const res = await fetchImpl(url, { method: o.method ?? "GET", headers: o.headers ?? {}, ...(o.body != null ? { body: o.body } : {}) });
      if (res.ok) return res;
      lastErr = new ApiError(source, path, res.status);
      if (res.status !== 429 && res.status < 500) break;
      retryAfter = RETRY_AFTER_HEADERS.map((h) => res.headers?.get(h)).find((v) => v != null) ?? null;
    } catch (e) {
      // Do not pass the raw error on: it can carry request details.
      const n = networkCause(e);
      lastErr = new ApiError(source, path, null, n.cause, n.code);
    }
    if (attempt + 1 >= tries) break;
    const ms = retryWaitMs(attempt + 1, retryAfter, Date.now(), o.baseWaitMs);
    o.log?.({ event: "http_retry", source, path, status: lastErr.status, attempt: attempt + 1, wait_ms: ms, ...(lastErr.code ? { code: lastErr.code } : {}) });
    await wait(ms);
  }
  throw lastErr;
}

/** Request JSON with backoff on 429/5xx/network error. Errors carry the source, path and status only. */
export async function requestJson(fetchImpl: FetchLike, source: string, url: string, o: RequestOptions = {}): Promise<unknown> {
  const res = await fetchWithRetry(fetchImpl, source, url, o);
  try {
    return await res.json();
  } catch {
    throw new ApiError(source, o.path ?? new URL(url).pathname, res.status, "response was not JSON");
  }
}

/**
 * Request newline-delimited JSON (JSONL) with backoff on 429/5xx/network error: one object per non-empty line.
 * A line that is not a JSON object is counted in `invalid`, never dropped silently.
 */
export async function requestJsonLines(fetchImpl: FetchLike, source: string, url: string, o: RequestOptions = {}): Promise<{ rows: unknown[]; invalid: number }> {
  const res = await fetchWithRetry(fetchImpl, source, url, o);
  const path = o.path ?? new URL(url).pathname;
  if (!res.text) throw new ApiError(source, path, res.status, "response has no text body");
  const rows: unknown[] = [];
  let invalid = 0;
  for (const line of (await res.text()).split("\n")) {
    if (!line.trim()) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (v != null && typeof v === "object" && !Array.isArray(v)) rows.push(v);
      else invalid++;
    } catch {
      invalid++;
    }
  }
  return { rows, invalid };
}

/** GET JSON with one retry on 429/5xx/network error. */
export function getJson(fetchImpl: FetchLike, platform: string, url: string, headers: Record<string, string>, o: Pick<RetryOptions, "log" | "sleep"> = {}): Promise<unknown> {
  return requestJson(fetchImpl, platform, url, { headers, ...o });
}

/** One page of a paged list: its items and the cursor of the next page (null = last page). */
export interface Page<T, C> {
  items: T[];
  next: C | null;
}

/**
 * Read every page. Stopping early would store a partial read as if it were whole, so hitting the
 * page cap logs `page_cap_hit` and throws: the source read fails and is retried next run.
 */
export async function paginate<T, C>(o: { source: string; what: string; maxPages: number; log?: LogFn }, page: (cursor: C | null) => Promise<Page<T, C>>): Promise<T[]> {
  const out: T[] = [];
  let cursor: C | null = null;
  for (let i = 0; i < o.maxPages; i++) {
    const r: Page<T, C> = await page(cursor);
    out.push(...r.items);
    cursor = r.next;
    if (cursor == null) return out;
  }
  o.log?.({ event: "page_cap_hit", source: o.source, what: o.what, pages: o.maxPages, items: out.length });
  throw new ApiError(o.source, o.what, null, `more than ${o.maxPages} pages; stopped so a partial read is not stored`);
}

/** Thrown when a 200 response does not have the shape the connector reads. */
export function unexpectedShape(source: string, path: string): ApiError {
  return new ApiError(source, path, 200, "unexpected response shape");
}

/**
 * The list a 200 response carries in `field`. Absent is an empty list only when the body has no other
 * keys than `allowed` (Connect/proto3 JSON omits an empty list, so `{}` is "no rows"). Anything else
 * (a renamed field, an error envelope) is a changed API and throws: treating it as "no rows" would
 * zero every stored fact in the read window.
 */
export function listField<T>(body: unknown, field: string, source: string, path: string, allowed: string[] = []): T[] {
  if (body == null || typeof body !== "object" || Array.isArray(body)) throw unexpectedShape(source, path);
  const v = (body as Record<string, unknown>)[field];
  if (Array.isArray(v)) return v as T[];
  if (v === undefined && Object.keys(body).every((k) => allowed.includes(k))) return [];
  throw unexpectedShape(source, path);
}

/** Default fetch with a 30 s timeout per request. */
export const defaultFetch: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
