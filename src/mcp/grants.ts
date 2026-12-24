import type { IncomingMessage, ServerResponse } from "node:http";
import type { Sealer } from "../auth/cookies.ts";
import { emailForLog, type WebUser } from "../auth/index.ts";
import { isAdmin } from "../auth/policy.ts";
import type { SpendConfig, WebAuthConfig } from "../config/index.ts";
import { escapeHtml } from "../dashboard/html.ts";
import type { Db } from "../db.ts";
import { errorFields } from "../errors.ts";
import { fmtLocal } from "../time.ts";
import { readUtf8Body } from "./body.ts";
import { PAGE_HEADERS } from "./consent.ts";
import { openNonce, signNonce, type NonceFields } from "./nonce.ts";
import { listGrants, revokeAll, revokeGrant, revokeGrantIfPerson, type GrantRow } from "./store.ts";
import type { LogFn } from "./types.ts";

/**
 * The /grants page (spec section 7, "Managing grants without tracking keys"), behind the login gate: the signed-in
 * person's own grants with a Revoke button each; a current admin also sees every grant, a Revoke button on each and
 * "Revoke all" (the emergency stop that keeps the MCP on). Every POST carries a nonce sealed like the consent nonce,
 * over the action, the grant id and the session's person. A person's revoke changes only their own grant; the admin
 * POSTs check isAdmin on the session person at the POST, against today's config. Anything refused is `not_found` and
 * changes no row. Reads and writes go through highwater_mcp only (store.ts).
 */

export interface GrantsOptions {
  /** The live config object: web.auth is read on every request. */
  config: SpendConfig;
  /** highwater_mcp. */
  mcpDb: Db;
  log: LogFn;
  now: () => Date;
  /** Built from WEB_SESSION_SECRET: seals the revoke nonces (purpose "consent"). */
  sealer: Sealer;
}

/** How long the page's forms stay good. */
export const GRANTS_NONCE_TTL_S = 10 * 60;

type Action = "revoke" | "admin_revoke" | "admin_revoke_all";

const MAX_BODY = 4 * 1024;

const nonceFields = (person: string, action: Action, grant: string): NonceFields => ({ person, action, grant });

class TooLarge extends Error {}

/** The posted form (body.ts reads it); "too_large" past MAX_BODY bytes. Other read errors are thrown. */
async function readForm(req: IncomingMessage): Promise<URLSearchParams | "too_large"> {
  try {
    return new URLSearchParams(await readUtf8Body(req, MAX_BODY, () => new TooLarge("the form is too large")));
  } catch (e) {
    if (e instanceof TooLarge) return "too_large";
    throw e;
  }
}

function shell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#111}.note{color:#555;font-size:.9rem}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #ddd;vertical-align:top}form{margin:0}button{font-size:.95rem;padding:.25rem .8rem}.danger{margin-top:1rem}</style></head><body>
${body}
</body></html>`;
}

function sendPage(res: ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, PAGE_HEADERS).end(shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/grants">Back to your bots</a></p>`));
}

function form(action: string, fields: Record<string, string>, label: string): string {
  const hidden = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("");
  return `<form method="post" action="${escapeHtml(action)}">${hidden}<button type="submit">${escapeHtml(label)}</button></form>`;
}

export function grantsRoutes(o: GrantsOptions): { gated(req: IncomingMessage, res: ServerResponse, url: URL, user: WebUser): Promise<boolean> } {
  const { config, mcpDb: db, log, now, sealer } = o;
  const auth = (): WebAuthConfig => {
    if (!config.web.auth) throw new Error("web.auth is not configured");
    return config.web.auth;
  };
  const live = () => Boolean(config.web.mcp.enabled && config.web.auth);
  const tz = () => config.org.time_zone;

  /** A grant's state today, from the app clock: expired (absolute), idle (unused past idle_grant_days) or active. */
  const stateOf = (g: GrantRow, at: Date): string => {
    if (at.getTime() >= g.expiresAt.getTime()) return "expired";
    if (at.getTime() - g.lastUsedAt.getTime() >= config.web.mcp.idle_grant_days * 24 * 60 * 60_000) return "idle";
    return "active";
  };

  async function row(g: GrantRow & { clientName: string }, at: Date, person: string, action: Action, withPerson: boolean): Promise<string> {
    const nonce = await signNonce(sealer, nonceFields(person, action, String(g.id)), GRANTS_NONCE_TTL_S);
    const path = action === "revoke" ? "/grants/revoke" : "/grants/admin/revoke";
    return `<tr><td>${g.id}</td>${withPerson ? `<td>${escapeHtml(g.person)}</td>` : ""}<td>${escapeHtml(g.clientName)} <span class="note">(name given by the app, not verified)</span></td><td>${escapeHtml(g.scopes.join(" "))}</td><td>${escapeHtml(fmtLocal(g.createdAt, tz()))}</td><td>${escapeHtml(fmtLocal(g.lastUsedAt, tz()))}</td><td>${stateOf(g, at)}</td><td>${form(path, { grant_id: String(g.id), nonce }, "Revoke")}</td></tr>`;
  }

  async function page(res: ServerResponse, user: WebUser): Promise<void> {
    const at = now();
    const admin = isAdmin(user.email, auth());
    const own = await listGrants(db, user.email);
    const ownRows = await Promise.all(own.map((g) => row(g, at, user.email, "revoke", false)));
    const head = (withPerson: boolean) =>
      `<tr><th>Grant</th>${withPerson ? "<th>Person</th>" : ""}<th>App</th><th>Scopes</th><th>Created</th><th>Last used</th><th>State</th><th></th></tr>`;
    let body = `<h1>Your bots</h1>
<p>Signed in as ${escapeHtml(user.email)}. Each row is an app you allowed to use highwater as you. Revoke stops it at its next call.</p>
${ownRows.length ? `<table>${head(false)}${ownRows.join("")}</table>` : "<p>You have no bots.</p>"}`;
    if (admin) {
      const all = await listGrants(db, null);
      const allRows = await Promise.all(all.map((g) => row(g, at, user.email, "admin_revoke", true)));
      const allNonce = await signNonce(sealer, nonceFields(user.email, "admin_revoke_all", "all"), GRANTS_NONCE_TTL_S);
      body += `<h2>Every grant (admin)</h2>
${allRows.length ? `<table>${head(true)}${allRows.join("")}</table>` : "<p>No grants.</p>"}
<div class="danger"><p>Revoke all stops every bot at its next call. The MCP stays on; people can allow their bots again.</p>${form("/grants/admin/revoke-all", { nonce: allNonce }, "Revoke all")}</div>`;
    }
    res.writeHead(200, PAGE_HEADERS).end(shell("Your bots", body));
  }

  const notFound = (res: ServerResponse) => sendPage(res, 404, "Not found", "not_found");
  const done = (res: ServerResponse) => res.writeHead(303, { Location: "/grants", "Cache-Control": "no-store" }).end();

  /** The posted grant id and a nonce that opens for this person, action and grant; null otherwise (answered not_found, logged). */
  async function checked(req: IncomingMessage, res: ServerResponse, user: WebUser, action: Action): Promise<{ grant: string } | null> {
    const f = await readForm(req);
    const reason = action === "revoke" ? "user" : "admin";
    if (f === "too_large") {
      log({ event: "mcp_revoke", outcome: "not_found", detail: "too_large", reason, ...emailForLog(user.email) });
      notFound(res);
      return null;
    }
    const grant = action === "admin_revoke_all" ? "all" : (f.get("grant_id") ?? "");
    if (action !== "admin_revoke_all" && !/^[1-9][0-9]{0,15}$/.test(grant)) {
      log({ event: "mcp_revoke", outcome: "not_found", detail: "bad_request", reason, ...emailForLog(user.email) });
      notFound(res);
      return null;
    }
    const opened = await openNonce(sealer, f.get("nonce") ?? undefined, nonceFields(user.email, action, grant));
    if (!opened.ok) {
      log({ event: "mcp_revoke", outcome: "not_found", detail: "bad_nonce", nonce: opened.reason, reason, ...emailForLog(user.email) });
      notFound(res);
      return null;
    }
    // The admin forms check the session person against today's config at the POST (a nonce from when they were an admin is not enough).
    if (action !== "revoke" && !isAdmin(user.email, auth())) {
      log({ event: "mcp_revoke", outcome: "not_found", detail: "not_admin", reason, ...emailForLog(user.email) });
      notFound(res);
      return null;
    }
    return { grant };
  }

  async function revokeOwn(req: IncomingMessage, res: ServerResponse, user: WebUser): Promise<void> {
    const c = await checked(req, res, user, "revoke");
    if (!c) return;
    const id = Number(c.grant);
    if (!(await revokeGrantIfPerson(db, id, user.email, now()))) {
      log({ event: "mcp_revoke", grant_id: id, outcome: "not_found", reason: "user", ...emailForLog(user.email) });
      return notFound(res);
    }
    log({ event: "mcp_revoke", grant_id: id, outcome: "revoked", reason: "user", ...emailForLog(user.email) });
    done(res);
  }

  async function adminRevoke(req: IncomingMessage, res: ServerResponse, user: WebUser): Promise<void> {
    const c = await checked(req, res, user, "admin_revoke");
    if (!c) return;
    const id = Number(c.grant);
    if (!(await revokeGrant(db, id, "admin", now()))) {
      log({ event: "mcp_revoke", grant_id: id, outcome: "not_found", reason: "admin", ...emailForLog(user.email) });
      return notFound(res);
    }
    log({ event: "mcp_revoke", grant_id: id, outcome: "revoked", reason: "admin", ...emailForLog(user.email) });
    done(res);
  }

  async function adminRevokeAll(req: IncomingMessage, res: ServerResponse, user: WebUser): Promise<void> {
    const c = await checked(req, res, user, "admin_revoke_all");
    if (!c) return;
    const count = await revokeAll(db, now());
    log({ event: "mcp_revoke", grant_id: "all", outcome: "revoked", reason: "admin", count, ...emailForLog(user.email) });
    done(res);
  }

  async function guarded(res: ServerResponse, fn: () => Promise<void>): Promise<true> {
    try {
      await fn();
    } catch (e) {
      log({ event: "mcp_grants_error", ...errorFields(e) });
      // Headers already out: the page cannot change, so end the connection rather than leave the response open.
      if (!res.headersSent) sendPage(res, 500, "Something went wrong", "The request failed. Try again.");
      else res.destroy();
    }
    return true;
  }

  return {
    async gated(req, res, url, user) {
      if (!live()) return false;
      const path = url.pathname;
      const method = req.method ?? "GET";
      if (path === "/grants" && (method === "GET" || method === "HEAD")) return guarded(res, () => page(res, user));
      if (method !== "POST") return false;
      if (path === "/grants/revoke") return guarded(res, () => revokeOwn(req, res, user));
      if (path === "/grants/admin/revoke") return guarded(res, () => adminRevoke(req, res, user));
      if (path === "/grants/admin/revoke-all") return guarded(res, () => adminRevokeAll(req, res, user));
      return false;
    },
  };
}
