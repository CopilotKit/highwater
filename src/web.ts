import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WebAuth } from "./auth/index.ts";
import { localBindProblem, localRequestRefusal, type LocalMode } from "./auth/local.ts";
import { checkOrigin, clientIp, ORIGIN_EXEMPT_PATHS, type CloudflareLock } from "./cloudflare.ts";
import type { SpendConfig } from "./config/index.ts";
import { lastRuns, type Db } from "./db.ts";
import { dashboardPages, movedPath, type Page } from "./dashboard/index.ts";
import { REVIEW_PATH, reviewEndpoint } from "./dashboard/review.ts";
import { mayOpen } from "./dashboard/serve.ts";
import { ALWAYS_ACCRUE_PATH, alwaysAccrueEndpoint, PREPAID_CREDITS_PATH, prepaidCreditsEndpoint } from "./dashboard/v2/index.ts";
import { sourceFreshness } from "./freshness.ts";
import { createMcp } from "./mcp/index.ts";
import type { McpWiring } from "./mcp/types.ts";
import { PRODUCT } from "./name.ts";
import { errorDetail, safeError } from "./errors.ts";

export interface WebOptions {
  config: SpendConfig;
  db: Db;
  port: number;
  log: (m: Record<string, unknown>) => void;
  /** The login gate. Required when the config has web.auth; null means no login is configured. */
  auth: WebAuth | null;
  /** The push sources' endpoints (receive.ts), before the login gate: each has its own ingest key. */
  pushes?: ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>)[];
  /**
   * The review login (web.review_database_url_env): with it, an admin can mark a personal-looking charge as company
   * (POST /api/charges/:id/review, dashboard/review.ts) and the overview draws the [X]. Without it, neither exists.
   */
  reviewDb?: Db | null;
  /**
   * The finance reviewers' digest buttons (personal-review.ts slackActionsEndpoint, POST /slack/actions): before the
   * login gate, authorized by Slack's request signature. Absent: that path is a plain 404.
   */
  slackActions?: ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>) | null;
  /**
   * Local mode (auth/local.ts, HIGHWATER_LOCAL=1): `auth` is the local gate, the server binds local.host (loopback, or
   * 0.0.0.0 in a loopback-published container) and answers 403 to any request whose socket peer local mode does not serve.
   */
  local?: LocalMode | null;
  /**
   * The origin lock (cloudflare.ts, HIGHWATER_CLOUDFLARE): every request but /livez and /healthz must carry the right
   * X-Origin-Auth, else 403 (enforce) or served and logged (log). Null or absent: off. Never with local mode.
   */
  cloudflare?: CloudflareLock | null;
  /** The dashboard's clock (dashboard/index.ts). Tests may pin it; default the system clock. */
  now?: () => Date;
  /**
   * The MCP (mcp/index.ts, web.mcp): its two logins, the tools for this config and the session secret. Used only with
   * a login gate, outside local mode and with web.mcp.enabled; otherwise /mcp, /oauth/* and /grants are plain 404s.
   */
  mcp?: McpWiring | null;
}

/** Without a login, the server listens here only: nothing outside the machine can reach it. */
const LOCAL_ONLY_HOST = "127.0.0.1";

/**
 * GET /livez (database reachable) and /healthz (every source's data is fresh), open to the host's checks.
 * Push sources (Connector.receive, receive.ts) take their POSTs with their own ingest key, e.g. Claude Code's usage at
 * /otlp/v1/metrics; the other paths under their prefix are refused. Old dashboard addresses (/v2/..., v1's /payments) answer 301 to the page that replaced them: the target is
 * itself behind the login, so this shows nothing. Also before the login gate: POST /slack/actions (Slack's signature)
 * and, with the MCP on, its public routes (/mcp with its own bearer token, the OAuth metadata, /oauth/register, /token,
 * /revoke and /device_authorization). Everything else passes through the login gate first; with no login configured
 * it is 404 and the server binds 127.0.0.1 only (fail closed).
 */
export function startWeb(o: WebOptions): Server {
  const { config, db, log, auth } = o;
  if (config.web.auth && !auth) throw new Error("web.auth is configured but no login gate was given: refusing to serve without it");
  const failed = (path: string, e: unknown) => {
    const { code, stack } = errorDetail(e);
    log({ event: "web_check_failed", path, error: safeError(e), ...(code != null ? { code } : {}), ...(stack != null ? { stack } : {}) });
  };

  const livez = async (res: ServerResponse) => {
    // Process up and database reachable: for the host's deploy healthcheck.
    const ok = await db.query("select 1").then(
      () => true,
      (e: unknown) => {
        failed("/livez", e);
        return false;
      },
    );
    res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" }).end(JSON.stringify({ ok }));
  };

  // /healthz: fresh data. 503 when any enabled source has no good read within its own allowed lag, or its data stopped.
  const healthz = async (res: ServerResponse) => {
    try {
      // Each enabled, collecting source has its own allowed lag (freshness.ts, shared with the dashboard).
      const fresh = sourceFreshness(config, await lastRuns(db), o.now?.() ?? new Date());
      const sources: Record<string, { ok: boolean; ok_at: Date | null; hours_ago: number | null; max_lag_hours: number; newest_day: string | null; problem: string | null }> = {};
      for (const f of fresh) sources[f.id] = { ok: f.ok, ok_at: f.okAt, hours_ago: f.hoursAgo, max_lag_hours: f.maxLagHours, newest_day: f.newestDay, problem: f.problem };
      const stale = fresh.filter((f) => !f.ok).map((f) => f.id);
      const ok = fresh.length > 0 && stale.length === 0;
      res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" }).end(JSON.stringify({ ok, stale, sources }));
    } catch (e) {
      failed("/healthz", e);
      res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: "database unreachable" }));
    }
  };

  const open: Record<string, (res: ServerResponse) => Promise<void>> = { "/livez": livez, "/healthz": healthz };
  // Pages behind the login: the dashboard (dashboard/index.ts). Read-only; the one write is a review, through its own login.
  const reviewCharge = auth && o.reviewDb ? reviewEndpoint({ config, db: o.reviewDb, log }) : null;
  // The month-end "always accrue" toggle: stored through the same review login, so it exists only with it.
  const alwaysAccrue = auth && o.reviewDb ? alwaysAccrueEndpoint({ config, db, reviewDb: o.reviewDb, log }) : null;
  // The month-end "prepaid credits" toggle: the same login, the same rules.
  const prepaidCredits = auth && o.reviewDb ? prepaidCreditsEndpoint({ config, db, reviewDb: o.reviewDb, log }) : null;
  const pages: Record<string, Page> = dashboardPages({ config, db, log, reviews: reviewCharge != null, ...(o.now ? { now: o.now } : {}) });
  const notFound = (res: ServerResponse) => res.writeHead(404, { "Content-Type": "text/plain" }).end(`${PRODUCT}\n`);

  const local = o.local ?? null;
  if (local) {
    if (!auth) throw new Error("local mode needs its login gate: refusing to serve without it");
    // The last check before listening: local mode never binds a non-loopback address (but a loopback-published container's).
    const problem = localBindProblem(local.host, local);
    if (problem) throw new Error(problem);
  }
  const cloudflare = o.cloudflare ?? null;
  if (local && cloudflare) throw new Error("local mode serves this machine only: it never runs behind Cloudflare");
  const host = local ? local.host : auth ? undefined : LOCAL_ONLY_HOST;
  if (!auth) log({ event: "web_auth_disabled", host: LOCAL_ONLY_HOST, reason: "no web.auth in the config: listening on 127.0.0.1 only and serving /livez and /healthz only" });
  // The MCP: only behind a real login gate (its consent needs a signed-in person), never in local mode.
  const mcpOff = !config.web.mcp.enabled ? null : !auth ? "no web.auth" : local ? "local mode" : !o.mcp ? "no MCP wiring (MCP_DATABASE_URL)" : null;
  if (mcpOff) log({ event: "mcp_disabled", reason: mcpOff });
  const mcp = config.web.mcp.enabled && auth && !local && o.mcp ? createMcp({ config, wiring: o.mcp, log, now: o.now ?? (() => new Date()), cloudflareOn: cloudflare != null }) : null;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // Local mode serves this machine only: a local socket peer, a local Host (no DNS rebinding) and no proxy header.
    const refused = local ? localRequestRefusal(req, local) : null;
    if (refused) {
      log({ event: "web_local_refused", reason: refused, peer: req.socket.remoteAddress ?? null });
      return res.writeHead(403, { "Content-Type": "text/plain" }).end("local mode: this machine only\n");
    }
    // A request target that is no URL (`//`, `//[`, `http://[`) is answered 400 and logged: it never reaches a handler.
    const url = URL.parse(req.url ?? "/", "http://local");
    if (!url) {
      log({ event: "web_bad_request", target: (req.url ?? "").slice(0, 200), peer: req.socket.remoteAddress ?? null });
      return res.writeHead(400, { "Content-Type": "text/plain" }).end("bad request\n");
    }
    const health = open[url.pathname];
    if (health) return health(res);
    // The origin lock: only Cloudflare knows the secret, so a request without it came to the host directly.
    if (cloudflare && !ORIGIN_EXEMPT_PATHS.has(url.pathname)) {
      const origin = checkOrigin(req, cloudflare);
      if (!origin.ok) {
        const ua = req.headers["user-agent"];
        log({ event: "web_origin_refused", mode: cloudflare.mode, would_block: true, reason: origin.reason, method: req.method ?? "GET", path: url.pathname, ip: clientIp(req), user_agent: typeof ua === "string" ? ua.slice(0, 200) : null });
        if (cloudflare.mode === "enforce") return res.writeHead(403, { "Content-Type": "text/plain", ...(req.complete ? {} : { Connection: "close" }) }).end("forbidden\n");
      }
    }
    // Push sources: authorized by their own ingest key (never a login). With none configured, a plain 404 below.
    for (const push of o.pushes ?? []) if (await push(req, res, url)) return;
    // The reviewers' digest buttons: authorized by Slack's signature (never a login).
    if (o.slackActions && (await o.slackActions(req, res, url))) return;
    // The MCP's public routes: OAuth metadata and endpoints, and /mcp (its own bearer auth), before the login gate.
    if (mcp && (await mcp.public(req, res, url))) return;
    if (!auth) return notFound(res);
    const moved = movedPath(url.pathname, pages);
    if (moved) {
      log({ event: "web_moved", path: url.pathname, to: moved });
      return res.writeHead(301, { Location: `${moved}${url.search}`, "Cache-Control": "no-store" }).end();
    }
    // The one auth middleware: every route below this line has a signed-in user.
    const user = await auth.gate(req, res, url).catch((e: unknown) => {
      log({ event: "auth_gate_failed", path: url.pathname, error: safeError(e), ...errorDetail(e) });
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" }).end("sign-in error\n");
      return null;
    });
    if (!user) return;
    // The MCP's signed-in routes: /oauth/authorize, /oauth/device and /grants.
    if (mcp && (await mcp.gated(req, res, url, user))) return;
    // A review (admins only: the handler answers anyone else 404, like an admin-only page).
    const review = reviewCharge ? REVIEW_PATH.exec(url.pathname) : null;
    if (reviewCharge && review) return reviewCharge(req, res, user, review[1]);
    if (alwaysAccrue && url.pathname === ALWAYS_ACCRUE_PATH) return alwaysAccrue(req, res, user);
    if (prepaidCredits && url.pathname === PREPAID_CREDITS_PATH) return prepaidCredits(req, res, user);
    const page = Object.hasOwn(pages, url.pathname) ? pages[url.pathname] : undefined;
    // An admin-only page is the same 404 as an unknown path to anyone else (dashboard/serve.ts adminOnly).
    if (!page || !mayOpen(page, user)) {
      log({ event: "web_not_found", path: url.pathname, reason: page ? "admin_only" : "no_route", admin: user.admin });
      return notFound(res);
    }
    return page(req, res, user);
  };

  return createServer((req, res) => {
    // The safety net: a handler that throws answers 500 for its own request; it never stops the server.
    handle(req, res).catch((e: unknown) => {
      log({ event: "web_request_failed", path: URL.parse(req.url ?? "/", "http://local")?.pathname ?? null, error: safeError(e), ...errorDetail(e) });
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" }).end("server error\n");
      else res.destroy();
    });
  }).listen(o.port, host, () => log({ event: "web_listening", port: o.port, host: host ?? "all", auth: local ? "local" : config.web.auth?.provider ?? "none", cloudflare: cloudflare?.mode ?? "off", pushes: o.pushes?.length ?? 0, reviews: reviewCharge != null, slack_actions: o.slackActions != null, mcp: mcp != null }));
}
