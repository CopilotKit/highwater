import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebAuthConfig, WebConfig } from "../config/index.ts";
import { escapeHtml } from "../dashboard/html.ts";
import { normalizeEmail } from "../email.ts";
import { errorFields } from "../errors.ts";
import { defaultFetch } from "../http.ts";
import type { FetchLike, LogFn } from "../types.ts";
import { cookie, readCookies, Sealer } from "./cookies.ts";
import { IdTokenError, OidcClient, PROVIDERS, randomToken, type ProviderEndpoints } from "./oidc.ts";
import { denialFor, isAdmin, isAuthorized, unauthorizedAdmins } from "./policy.ts";

export type { ProviderEndpoints } from "./oidc.ts";

/** A signed-in person in web.auth.authorized_users. `admin`: also in web.auth.authorized_admins (auth/policy.ts), decided on the server only. */
export interface WebUser {
  email: string;
  domain: string;
  admin: boolean;
  /** Local mode's user (auth/local.ts): no sign-in, so the page shows the local-mode banner and no "Sign out". */
  local?: boolean;
}

/**
 * The login gate: the one auth middleware. web.ts answers some routes before it: /livez, /healthz, push endpoints,
 * Slack actions, the MCP's public routes (OAuth metadata and endpoints, and /mcp) and the 301s for moved pages.
 * Every other route goes through it.
 * gate() answers /auth/* itself, challenges a request without a session, and answers 403 (the bare denial page) to a
 * signed-in user authorized_users does not list; it returns the user when the request may go on to the app, or null
 * when it already answered.
 */
export interface WebAuth {
  gate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<WebUser | null>;
}

export interface WebAuthOptions {
  web: WebConfig;
  secrets: { clientId: string; clientSecret: string; sessionSecret: string };
  log: LogFn;
  /** Tests point this at a local issuer. Default: the provider web.auth names. */
  provider?: ProviderEndpoints;
  fetchImpl?: FetchLike;
}

/** How long a login may take, from /auth/login to /auth/callback. */
const LOGIN_TTL_S = 10 * 60;
const CALLBACK = "/auth/callback";

/** Only a local path (not //host or /\host, which browsers treat as another site). */
function localPath(p: string | null | undefined): string {
  return p && p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/\\") ? p : "/";
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The page a signed-in user authorized_users does not list gets, on every route but /auth/*: who they are signed in as and
 * nothing else (no app chrome, nav or data), so it says nothing about the site.
 */
function notAllowedPage(res: ServerResponse, email: string, cookies: string[]): void {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>No access</title></head><body><p>You're signed in as ${escapeHtml(email)}, which doesn't have access to this site. Ask an admin.</p></body></html>`;
  res.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff", "Set-Cookie": cookies }).end(body);
}

/** A refused address in the logs: its domain and a short hash (enough to tell people apart), never the address. */
export function emailForLog(email: string): { domain: string; email_hash: string } {
  const e = normalizeEmail(email);
  return { domain: e.slice(e.lastIndexOf("@") + 1), email_hash: createHash("sha256").update(e).digest("hex").slice(0, 16) };
}

function text(res: ServerResponse, status: number, body: string, headers: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers }).end(`${body}\n`);
}

export function createWebAuth(o: WebAuthOptions): WebAuth {
  if (!o.web.auth || !o.web.public_url) throw new Error("web.auth and web.public_url must be configured to create the login gate");
  const auth: WebAuthConfig = o.web.auth;
  const { log } = o;
  const provider = o.provider ?? PROVIDERS[auth.provider];
  if (!provider) throw new Error(`unknown web.auth.provider "${auth.provider}"`);
  const oidc = new OidcClient({
    provider,
    clientId: o.secrets.clientId,
    clientSecret: o.secrets.clientSecret,
    redirectUri: `${o.web.public_url}${CALLBACK}`,
    allowedDomains: auth.allowed_domains,
    fetchImpl: o.fetchImpl ?? defaultFetch,
    log,
  });
  const sealer = new Sealer(o.secrets.sessionSecret);
  const sessionName = auth.cookie.name;
  const loginName = `${auth.cookie.name}_login`;
  const deniedName = `${auth.cookie.name}_denied`;
  const sessionTtlS = auth.session_hours * 3600;
  const setCookie = (name: string, value: string, maxAgeSeconds: number) => cookie(name, value, { maxAgeSeconds, secure: auth.cookie.secure });
  const clearSession = () => setCookie(sessionName, "", 0);
  log({ event: "auth_access_lists", authorized_users: auth.authorized_users.length, authorized_admins: auth.authorized_admins.length });
  const strayAdmins = unauthorizedAdmins(auth);
  // A config mistake: an admin not in authorized_users cannot sign in. The count only, never the addresses.
  if (strayAdmins) log({ event: "auth_access_lists_warning", reason: "authorized_admins not in authorized_users cannot sign in", admins_not_authorized: strayAdmins });

  /** Refuse a signed-in user authorized_users does not list: no session (any is cleared), the bare 403 page, logged. */
  async function notAllowed(res: ServerResponse, email: string, path: string, extra: string[] = []): Promise<void> {
    log({ event: "auth_not_authorized", path, ...emailForLog(email) });
    const denied = await sealer.seal({ email }, "denied", sessionTtlS);
    notAllowedPage(res, email, [...extra, clearSession(), setCookie(deniedName, denied, sessionTtlS)]);
  }


/**
 * Who a request is from, re-checked against today's policy on every request (a config change takes effect at once):
 * { user } when authorized_users lists them, { refused } (their email) when signed in but not authorized, or null.
 */
async function sessionUser(req: IncomingMessage, path: string): Promise<{ user: WebUser } | { refused: string } | null> {
  const cookies = readCookies(req.headers.cookie);
  const value = cookies.get(sessionName);
  if (value) {
    const opened = await sealer.open(value, "session");
    if ("refused" in opened) {
      log({ event: "auth_session_rejected", path, reason: opened.refused });
      return null;
    }
    const email = typeof opened.payload.email === "string" ? opened.payload.email : "";
    const domain = typeof opened.payload.domain === "string" ? opened.payload.domain : null;
    const denial = denialFor({ emailVerified: true, domain }, auth);
    if (denial || !domain) {
      log({ event: "auth_session_rejected", path, reason: denial ?? "no_domain", email });
      return null;
    }
    return isAuthorized(email, auth) ? { user: { email, domain, admin: isAdmin(email, auth) } } : { refused: email };
  }
  // Refused at sign-in: still refused while authorized_users leaves them out; once it lists them, sign in again.
  const denied = await sealer.open(cookies.get(deniedName), "denied");
  const email = "refused" in denied || typeof denied.payload.email !== "string" ? null : denied.payload.email;
  return email && !isAuthorized(email, auth) ? { refused: email } : null;
}

  async function login(res: ServerResponse, url: URL): Promise<void> {
    const state = randomToken();
    const nonce = randomToken();
    const codeVerifier = randomToken();
    const returnTo = localPath(url.searchParams.get("return_to"));
    let location: string;
    try {
      location = await oidc.authorizationUrl({ state, nonce, codeVerifier });
    } catch (e) {
      log({ event: "auth_login_failed", reason: "discovery_failed", ...errorFields(e) });
      text(res, 502, "Sign-in is unavailable: the identity provider could not be reached.");
      return;
    }
    const sealed = await sealer.seal({ state, nonce, codeVerifier, returnTo }, "login", LOGIN_TTL_S);
    log({ event: "auth_login_start", provider: auth.provider, return_to: returnTo });
    res.writeHead(302, { Location: location, "Set-Cookie": setCookie(loginName, sealed, LOGIN_TTL_S), "Cache-Control": "no-store" }).end();
  }

  async function callback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const clearLogin = setCookie(loginName, "", 0);
    const deny = (status: number, reason: string, message: string, extra: Record<string, unknown> = {}) => {
      log({ event: "auth_denied", reason, status, ...extra });
      text(res, status, message, { "Set-Cookie": clearLogin });
    };
    const providerError = url.searchParams.get("error");
    if (providerError) {
      // An OAuth error code (access_denied, ...): fixed vocabulary, safe to log. Never error_description.
      deny(400, "provider_error", "Sign-in was cancelled or refused by the identity provider.", { error: providerError.slice(0, 64) });
      return;
    }
    const opened = await sealer.open(readCookies(req.headers.cookie).get(loginName), "login");
    const state = url.searchParams.get("state") ?? "";
    if ("refused" in opened || typeof opened.payload.state !== "string" || !sameSecret(state, opened.payload.state)) {
      deny(400, "bad_state", "Sign-in failed: this login link is stale or was not started here. Try again.", { detail: "refused" in opened ? `login cookie ${opened.refused}` : "state mismatch" });
      return;
    }
    const tx = opened.payload as { state: string; nonce?: unknown; codeVerifier?: unknown; returnTo?: unknown };
    const code = url.searchParams.get("code");
    if (!code || typeof tx.codeVerifier !== "string" || typeof tx.nonce !== "string") {
      deny(400, "missing_code", "Sign-in failed: the identity provider sent no code.");
      return;
    }
    let idToken: string;
    try {
      idToken = await oidc.exchange(code, tx.codeVerifier);
    } catch (e) {
      deny(502, "token_exchange_failed", "Sign-in failed: the identity provider did not accept the login.", errorFields(e));
      return;
    }
    let verified: Awaited<ReturnType<OidcClient["verify"]>>;
    try {
      verified = await oidc.verify(idToken, tx.nonce);
    } catch (e) {
      deny(401, "invalid_id_token", "Sign-in failed: the identity token was not valid.", e instanceof IdTokenError ? { detail: e.detail } : errorFields(e));
      return;
    }
    const { identity } = verified;
    if (!verified.nonceOk) {
      deny(400, "bad_nonce", "Sign-in failed: the identity token does not belong to this login. Try again.", { email: identity.email });
      return;
    }
    const denial = denialFor(identity, auth);
    if (denial || !identity.domain) {
      const message = denial === "unverified_email" ? "Sign-in refused: the account's email address is not verified." : "Sign-in refused: this account is not in an allowed domain.";
      deny(403, denial ?? "wrong_domain", message, { email: identity.email, hd: identity.domain });
      return;
    }
    // SSO authenticated them; authorized_users authorizes. Not listed: no session.
    if (!isAuthorized(identity.email, auth)) {
      await notAllowed(res, identity.email, CALLBACK, [clearLogin]);
      return;
    }
    const session = await sealer.seal({ email: identity.email, domain: identity.domain, sub: identity.sub }, "session", sessionTtlS);
    const returnTo = localPath(typeof tx.returnTo === "string" ? tx.returnTo : "/");
    log({ event: "auth_login_ok", email: identity.email, hd: identity.domain, admin: isAdmin(identity.email, auth), return_to: returnTo, session_hours: auth.session_hours });
    res.writeHead(302, { Location: returnTo, "Set-Cookie": [setCookie(sessionName, session, sessionTtlS), clearLogin, setCookie(deniedName, "", 0)], "Cache-Control": "no-store" }).end();
  }

  async function logout(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const who = await sessionUser(req, url.pathname);
    log({ event: "auth_logout", ...(who && "user" in who ? { email: who.user.email } : who ? emailForLog(who.refused) : { email: null }) });
    text(res, 200, "Signed out. Sign in again at /auth/login", { "Set-Cookie": [clearSession(), setCookie(deniedName, "", 0)] });
  }

  return {
    async gate(req, res, url) {
      const path = url.pathname;
      if (path === "/auth/login") {
        await login(res, url);
        return null;
      }
      if (path === CALLBACK) {
        await callback(req, res, url);
        return null;
      }
      if (path === "/auth/logout") {
        await logout(req, res, url);
        return null;
      }
      const who = await sessionUser(req, path);
      if (who && "user" in who) return who.user;
      if (who) {
        await notAllowed(res, who.refused, path);
        return null;
      }
      const method = req.method ?? "GET";
      log({ event: "auth_required", path, method });
      if (method === "GET" || method === "HEAD") {
        res.writeHead(302, { Location: `/auth/login?return_to=${encodeURIComponent(localPath(`${path}${url.search}`))}`, "Cache-Control": "no-store" }).end();
      } else {
        text(res, 401, "Sign in first: /auth/login");
      }
      return null;
    },
  };
}
