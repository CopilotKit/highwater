import { ConnectorError } from "../errors.ts";
import { paginate, requestJson, requestJsonLines, type Page } from "../http.ts";
import type { FetchLike, LogFn } from "../types.ts";

/**
 * The HTTP client every connector reads its vendor with: one base URL, the auth headers, the retry policy and the page
 * cap in one place, over the shared retry loop (http.ts fetchWithRetry: 429, 5xx and network errors, Retry-After wins).
 * Errors carry the source, path and status only (ApiError), never a header or a body.
 */

/** Tries in total for every vendor request (one try and two retries). */
export const VENDOR_TRIES = 3;
/** Pages read before a list is called runaway (http.ts paginate throws, so a partial read is never stored). */
export const VENDOR_MAX_PAGES = 50;

/** `Authorization: Bearer <token>`. */
export const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

export interface VendorClientOptions {
  /** The connector type, used in errors and `http_retry` / `page_cap_hit` logs. */
  source: string;
  /** Prefix of every request path ("https://api.example.com/v1"). A path that is a full URL is used as it is. */
  base: string;
  /** Sent with every request: the auth headers. Never logged. */
  headers?: Record<string, string>;
  fetchImpl: FetchLike;
  log?: LogFn;
  /** Waits between retries. Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  /** Default VENDOR_TRIES. */
  tries?: number;
  /** Default VENDOR_MAX_PAGES. */
  maxPages?: number;
}

export interface CallOptions {
  /** Added to (and winning over) the client's headers for this call. */
  headers?: Record<string, string>;
  /** What to call the path in errors, when the real path is long or carries ids. */
  path?: string;
}

export interface VendorClient {
  readonly source: string;
  /** GET `base + path` (the path may carry its query) and parse the JSON body. */
  get(path: string, o?: CallOptions): Promise<unknown>;
  /** GET `base + path` and parse a JSONL body: one object per line, and the count of lines that are not one. */
  getLines(path: string, o?: CallOptions): Promise<{ rows: unknown[]; invalid: number }>;
  /** POST `body` to `base + path` and parse the JSON body. */
  post(path: string, body: string, o?: CallOptions): Promise<unknown>;
  /** Every page of a list: `page` reads one page from a cursor (null = the first). Throws past the page cap. */
  pages<T, C>(what: string, page: (cursor: C | null) => Promise<Page<T, C>>, maxPages?: number): Promise<T[]>;
}

export function vendorClient(o: VendorClientOptions): VendorClient {
  const url = (path: string) => (/^https?:\/\//.test(path) ? path : `${o.base}${path}`);
  const opts = (method: string, body: string | undefined, c: CallOptions = {}) => ({
    method,
    headers: { ...o.headers, ...c.headers },
    ...(body != null ? { body } : {}),
    tries: o.tries ?? VENDOR_TRIES,
    log: o.log,
    ...(o.sleep ? { sleep: o.sleep } : {}),
    ...(c.path ? { path: c.path } : {}),
  });
  const call = (method: string, path: string, body: string | undefined, c: CallOptions = {}) => requestJson(o.fetchImpl, o.source, url(path), opts(method, body, c));
  return {
    source: o.source,
    get: (path, c) => call("GET", path, undefined, c),
    getLines: (path, c) => requestJsonLines(o.fetchImpl, o.source, url(path), opts("GET", undefined, c)),
    post: (path, body, c) => call("POST", path, body, c),
    pages: (what, page, maxPages) => paginate({ source: o.source, what, maxPages: maxPages ?? o.maxPages ?? VENDOR_MAX_PAGES, log: o.log }, page),
  };
}

export interface OAuthTokenOptions {
  /** The connector type: errors and the log line name it. */
  source: string;
  /** The token endpoint. */
  url: string;
  /** What to call the endpoint in errors, when its URL carries an id (a tenant). Default: the URL's path. */
  path?: string;
  /** The form: the grant and its credentials (client credentials, a refresh token, a signed assertion). Never logged. */
  form: Record<string, string>;
  /** Sent with the token request (HTTP Basic client authentication). Never logged. */
  headers?: Record<string, string>;
  fetchImpl: FetchLike;
  log?: LogFn;
}

/**
 * An OAuth access token from a token endpoint: one form POST over the shared retry loop. A body without a token is a
 * ConnectorError naming the source. Logged as `oauth_token_read` with the grant type only, never a credential.
 */
export async function oauthToken(o: OAuthTokenOptions): Promise<string> {
  const t0 = Date.now();
  const client = vendorClient({ source: o.source, base: "", fetchImpl: o.fetchImpl, log: o.log });
  const body = (await client.post(o.url, new URLSearchParams(o.form).toString(), { headers: { ...o.headers, "Content-Type": "application/x-www-form-urlencoded" }, path: o.path ?? new URL(o.url).pathname })) as { access_token?: unknown } | null;
  const token = body?.access_token;
  if (typeof token !== "string" || !token) throw new ConnectorError(`${o.source}: no access token returned`);
  o.log?.({ event: "oauth_token_read", source: o.source, grant: o.form.grant_type ?? null, ms: Date.now() - t0 });
  return token;
}

/*
 * Cursor adapters: how each vendor dialect names its next page. Each returns null on the last page.
 */

/** `{ has_more, last_id }` lists (OpenAI, Anthropic): the next page starts after the last id. `fallback`: an id to use when `last_id` is missing. */
export function lastIdCursor(body: { has_more?: boolean | null; last_id?: string | null } | null | undefined, fallback: string | null = null): string | null {
  if (!body?.has_more) return null;
  return body.last_id || fallback;
}

/** `{ has_more, next_page }` (OpenAI and Anthropic cost reports): an opaque page token. */
export function nextPageCursor(body: { has_more?: boolean | null; next_page?: string | null } | null | undefined): string | null {
  return body?.has_more ? body.next_page || null : null;
}

/** A string field that holds the next page's token (`next_cursor`, `nextPageToken`): missing or empty is the last page. */
export function fieldCursor(body: unknown, field: string): string | null {
  const v = body != null && typeof body === "object" ? (body as Record<string, unknown>)[field] : undefined;
  return typeof v === "string" && v ? v : null;
}

/** Offset paging: a short page is the last one. */
export function nextOffset(offset: number | null, got: number, pageSize: number): number | null {
  return got < pageSize ? null : (offset ?? 0) + pageSize;
}
