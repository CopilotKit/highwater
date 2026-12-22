import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebUser } from "../auth/index.ts";
import { errorDetail, safeError } from "../errors.ts";
import type { Html } from "./html.ts";

/**
 * A page behind the login. Every route other than /livez, /healthz and /auth/* is one of these. `adminOnly`: only an
 * admin may open it (adminOnly(), mayOpen()); to anyone else it does not exist.
 */
export type Page = ((req: IncomingMessage, res: ServerResponse, user: WebUser) => Promise<void>) & { readonly adminOnly?: true };

/**
 * The one admin gate, for routes and for the parts of a page: a page only an admin may open. Everyone else gets the
 * same 404 as an unknown path (web.ts), so nothing tells them it exists. Inside a page, the render gets the viewer
 * (pageServer) and shows admin-only parts on viewer.admin alone.
 */
export function adminOnly(page: Page): Page {
  return Object.assign((req: IncomingMessage, res: ServerResponse, user: WebUser) => page(req, res, user), { adminOnly: true as const });
}

/** May `user` open `page`? False for an admin-only page and a non-admin. */
export function mayOpen(page: Page, user: WebUser): boolean {
  return !page.adminOnly || user.admin;
}

/** What a page handler renders: a status, the frame's title and nav, the body, and how many rows it read. */
export interface Rendered<N extends string> {
  status: number;
  title: string;
  nav: N;
  body: Html;
  rows: number;
}

/** What a version's page frame gets to wrap a body. */
export interface FrameInput<N extends string> {
  title: string;
  nav: N;
  email: string;
  /** The viewer is an admin: the frame carries the admin-only parts' styles only then. */
  admin: boolean;
  /** Local mode (auth/local.ts): the page carries the "local mode, no sign-in" banner in place of "Sign out". */
  local?: boolean;
  timeZone: string;
  now: Date;
  body: Html;
}

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  // Script only from this origin (one file, no inline), fetch only to it; styles are inline; nothing may frame it.
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

export interface ServeOptions<N extends string> {
  log: (m: Record<string, unknown>) => void;
  clock: () => Date;
  timeZone: string;
  /** The version's page frame (head, top bar, footer) around a body. */
  frame: (f: FrameInput<N>) => string;
  /** What a page shows when the database cannot be read (answered 503). */
  unavailable: Omit<Rendered<N>, "status" | "rows">;
}

/**
 * Wraps a page renderer the same way for every dashboard version: GET and HEAD only, the version's frame,
 * no-store and a strict CSP. Each render is logged as `web_page` (path, admin, status, ms, rows); a failed read is
 * logged as `web_page_failed` and answered 503.
 */
export function pageServer<N extends string>(o: ServeOptions<N>) {
  const { log, clock, timeZone, frame } = o;
  return (path: string, render: (url: URL, now: Date, viewer: WebUser) => Promise<Rendered<N>>): Page =>
    async (req, res, user) => {
      const t0 = Date.now();
      const method = req.method ?? "GET";
      if (method !== "GET" && method !== "HEAD") {
        log({ event: "web_page", path, method, status: 405, ms: Date.now() - t0, rows: 0 });
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD", "Cache-Control": "no-store" }).end("method not allowed\n");
        return;
      }
      const now = clock();
      let r: Rendered<N>;
      try {
        r = await render(new URL(req.url ?? path, "http://local"), now, user);
      } catch (e) {
        const { code, stack } = errorDetail(e);
        log({ event: "web_page_failed", path, ms: Date.now() - t0, error: safeError(e), ...(code != null ? { code } : {}), ...(stack != null ? { stack } : {}) });
        r = { ...o.unavailable, status: 503, rows: 0 };
      }
      const out = frame({ title: r.title, nav: r.nav, email: user.email, admin: user.admin, local: user.local === true, timeZone, now, body: r.body });
      res.writeHead(r.status, HEADERS).end(method === "HEAD" ? undefined : out);
      // The query names the service, tab, sort and expansion asked for (ids only, never personal data).
      const query = URL.parse(req.url ?? path, "http://local")?.search;
      // via "swap": the page's script fetched it to swap the content in place (client.ts), not a navigation.
      const via = req.headers[SWAP_HEADER] ? "swap" : undefined;
      log({ event: "web_page", path, ...(query ? { query } : {}), ...(via ? { via } : {}), admin: user.admin, status: r.status, ms: Date.now() - t0, rows: r.rows });
    };
}

/** A download a page offers: the file's name (no extension), its bytes and type, and how many rows it read. null: no such thing (404). */
export interface Download {
  file: string;
  type: string;
  ext: "xlsx" | "csv";
  body: Uint8Array | string;
  rows: number;
  /** Logged with the download (counts and ids only, never a cell). */
  detail?: Record<string, unknown>;
}

/**
 * A download behind the login (Download .xlsx / CSV): GET and HEAD only, no-store, an attachment. The viewer is the
 * session's user (its admin flag from the session, never from the request). Logged as `web_export` (path, admin,
 * format, status, bytes, rows); a failed read is logged as `web_export_failed` and answered 503.
 */
export function downloadServer(o: { log: (m: Record<string, unknown>) => void; clock: () => Date }) {
  return (path: string, render: (url: URL, now: Date, viewer: WebUser) => Promise<Download | null>): Page =>
    async (req, res, user) => {
      const t0 = Date.now();
      const method = req.method ?? "GET";
      if (method !== "GET" && method !== "HEAD") {
        o.log({ event: "web_export", path, method, status: 405, ms: Date.now() - t0 });
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD", "Cache-Control": "no-store" }).end("method not allowed\n");
        return;
      }
      let d: Download | null;
      try {
        d = await render(new URL(req.url ?? path, "http://local"), o.clock(), user);
      } catch (e) {
        const { code, stack } = errorDetail(e);
        o.log({ event: "web_export_failed", path, admin: user.admin, ms: Date.now() - t0, error: safeError(e), ...(code != null ? { code } : {}), ...(stack != null ? { stack } : {}) });
        res.writeHead(503, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("the export could not be made: try again in a minute\n");
        return;
      }
      if (!d) {
        o.log({ event: "web_export", path, admin: user.admin, status: 404, ms: Date.now() - t0 });
        res.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("not found\n");
        return;
      }
      const bytes = typeof d.body === "string" ? Buffer.byteLength(d.body) : d.body.byteLength;
      res
        .writeHead(200, {
          "Content-Type": d.type,
          "Content-Length": bytes,
          "Content-Disposition": `attachment; filename="${d.file.replace(/[^A-Za-z0-9._-]+/g, "-")}.${d.ext}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        })
        .end(method === "HEAD" ? undefined : d.body);
      const query = URL.parse(req.url ?? path, "http://local")?.search;
      o.log({ event: "web_export", path, ...(query ? { query } : {}), admin: user.admin, format: d.ext, status: 200, ms: Date.now() - t0, bytes, rows: d.rows, ...(d.detail ?? {}) });
    };
}

/** A file passed through from a vendor (a Brex receipt), or a plain-text answer saying why there is none. */
export interface ServedFile {
  status: number;
  type: string;
  body: Uint8Array | string;
  /** Shown in the browser (a receipt), or saved; a plain-text answer has none. */
  disposition?: { kind: "inline" | "attachment"; file: string };
  /** Logged with the answer (ids and counts only: never a link, a name or a byte of the file). */
  detail?: Record<string, unknown>;
}

/**
 * A vendor file behind the login, passed through and never stored (a Brex receipt: its links expire, so it is fetched
 * on each click): GET and HEAD only, no-store, nosniff, no referrer; anything but an inline PDF or image is sandboxed.
 * The viewer is the session's user (its admin flag from the session). Logged as `web_file` (path, query, admin, status,
 * bytes, ms and the render's detail); a failure is logged as `web_file_failed` and answered 503.
 */
export function fileServer(o: { log: (m: Record<string, unknown>) => void; clock: () => Date }) {
  return (path: string, render: (url: URL, now: Date, viewer: WebUser) => Promise<ServedFile>): Page =>
    async (req, res, user) => {
      const t0 = Date.now();
      const method = req.method ?? "GET";
      if (method !== "GET" && method !== "HEAD") {
        o.log({ event: "web_file", path, method, status: 405, ms: Date.now() - t0 });
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD", "Cache-Control": "no-store" }).end("method not allowed\n");
        return;
      }
      const query = URL.parse(req.url ?? path, "http://local")?.search;
      let f: ServedFile;
      try {
        f = await render(new URL(req.url ?? path, "http://local"), o.clock(), user);
      } catch (e) {
        const { code } = errorDetail(e);
        o.log({ event: "web_file_failed", path, ...(query ? { query } : {}), admin: user.admin, ms: Date.now() - t0, error: safeError(e), ...(code != null ? { code } : {}) });
        res.writeHead(503, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("the file could not be read: try again in a minute\n");
        return;
      }
      const bytes = typeof f.body === "string" ? Buffer.byteLength(f.body) : f.body.byteLength;
      res
        .writeHead(f.status, {
          "Content-Type": f.type,
          "Content-Length": bytes,
          ...(f.disposition ? { "Content-Disposition": `${f.disposition.kind}; filename="${f.disposition.file.replace(/[^A-Za-z0-9._-]+/g, "-")}"` } : {}),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          // Inline is only ever a PDF or an image (the render decides), which the browser's own viewer shows: a CSP
          // sandbox there stops Chrome's PDF viewer. Everything else (a saved file, a text answer) runs nothing.
          ...(f.disposition?.kind === "inline" ? {} : { "Content-Security-Policy": "default-src 'none'; sandbox" }),
          "Referrer-Policy": "no-referrer",
        })
        .end(method === "HEAD" ? undefined : f.body);
      o.log({ event: "web_file", path, ...(query ? { query } : {}), admin: user.admin, status: f.status, ms: Date.now() - t0, bytes, ...(f.detail ?? {}) });
    };
}

/** Sent by the page's script on the fetches it swaps in place (lower case: how node names request headers). */
const SWAP_HEADER = "x-highwater-swap";

/**
 * A static asset behind the login (the page's script). GET and HEAD only; cached a day, since its address carries a
 * hash of its content. Logged as `web_asset` (path, status, bytes).
 */
export function assetServer(o: { log: (m: Record<string, unknown>) => void; path: string; type: string; body: string }): Page {
  const bytes = Buffer.byteLength(o.body);
  return async (req, res) => {
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      o.log({ event: "web_asset", path: o.path, method, status: 405 });
      res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD", "Cache-Control": "no-store" }).end("method not allowed\n");
      return;
    }
    res.writeHead(200, { "Content-Type": o.type, "Content-Length": bytes, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" }).end(method === "HEAD" ? undefined : o.body);
    o.log({ event: "web_asset", path: o.path, status: 200, bytes });
  };
}
