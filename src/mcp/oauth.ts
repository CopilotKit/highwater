import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Sealer } from "../auth/cookies.ts";
import { emailForLog, type WebUser } from "../auth/index.ts";
import { denialFor, isAdmin, isAuthorized } from "../auth/policy.ts";
import type { SpendConfig, WebAuthConfig } from "../config/index.ts";
import { inTransaction, type Db } from "../db.ts";
import { errorFields } from "../errors.ts";
import { readUtf8Body } from "./body.ts";
import { approvedScopes, offeredScopes, requestedScopes, sendConsent, sendPage } from "./consent.ts";
import { deviceRoutes } from "./device.ts";
import { requestIp } from "./ip.ts";
import { keyedLimiter, type KeyedLimiter } from "./limits.ts";
import { openNonce, signNonce } from "./nonce.ts";
import {
  claimAuthCode,
  claimRefresh,
  countClientsByIpHash,
  createGrant,
  getClient,
  getGrant,
  hashToken,
  insertAuthCode,
  insertClient,
  issueTokens,
  lookupAccess,
  lookupRefresh,
  revokeGrant,
  touchClient,
  touchGrant,
  type GrantRow,
  type IssuedTokens,
  type Q,
} from "./store.ts";
import { SCOPES, type AuthFailReason, type LogFn, type Scope } from "./types.ts";

/**
 * highwater-web's OAuth 2.1 authorization server for /mcp (spec section 7): the two metadata documents, dynamic client
 * registration, the authorize request and its consent page (behind the login gate), the token endpoint (authorization
 * code with PKCE S256 and resource binding, refresh with rotation and reuse detection, and the device grant through
 * device.ts), and revocation. Tokens are opaque; only their SHA-256 is stored (store.ts). Every time comparison uses
 * the app clock `now()`. Every endpoint has its own per-IP limit.
 */

/** Requests per minute per client IP, one bucket set per endpoint (spec section 9). Fixed: no config keys. */
export const OAUTH_IP_LIMITS = { register: 10, authorize: 30, device_authorization: 10, token: 60, revoke: 30 } as const;
export type OAuthLimitName = keyof typeof OAUTH_IP_LIMITS;

/** Clients one IP may register in a day (the per-IP cap on open registration, as in pathfinder). */
export const CLIENTS_PER_IP_PER_DAY = 50;
/** How long an authorization code lives (step 5). */
export const CODE_TTL_S = 60;
/** How long a consent nonce (and so the consent page) is good for. */
export const CONSENT_TTL_S = 10 * 60;

const MAX_BODY = 16 * 1024;
const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_CLIENT_NAME = 64;
const DAY_MS = 24 * 60 * 60_000;
const AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const GRANT_TYPES = ["authorization_code", "refresh_token", DEVICE_GRANT];

export interface OAuthOptions {
  /** The live config object: web.auth and web.mcp are read on every request. */
  config: SpendConfig;
  /** highwater_mcp. */
  mcpDb: Db;
  log: LogFn;
  now: () => Date;
  /** Built from WEB_SESSION_SECRET: seals the consent nonce. */
  sealer: Sealer;
  /** The Cloudflare origin lock is on (for the client IP: ip.ts). */
  cloudflareOn: boolean;
  /** Tests lower the per-IP limits; production passes none. */
  limits?: Partial<Record<OAuthLimitName, number>>;
  /**
   * The HMAC key for mcp_client.registered_ip_hash, so a stored hash cannot be reversed by enumerating addresses. When
   * none is given a random key per process is used: the per-IP registration cap then counts only clients registered
   * since this process started.
   */
  ipHashKey?: Uint8Array;
}

/** A route set the web server (or a test's mountGated) runs: `public` before the login gate, `gated` after it. */
export interface McpRoutes {
  public(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  gated(req: IncomingMessage, res: ServerResponse, url: URL, user: WebUser): Promise<boolean>;
}

/** A refused request, answered as an HTTP status and a fixed message. */
class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A token-endpoint check that failed: rolls the transaction back, answers invalid_grant, logs mcp_auth_failed. */
export class GrantFail extends Error {
  readonly reason: AuthFailReason;
  constructor(reason: AuthFailReason) {
    super(reason);
    this.reason = reason;
  }
}

/** What device.ts gets from this module (one limiter set, one way to answer, one way to issue tokens). */
export interface OAuthShared {
  config: SpendConfig;
  db: Db;
  log: LogFn;
  now: () => Date;
  sealer: Sealer;
  auth(): WebAuthConfig;
  publicUrl(): string;
  resourceUrl(): string;
  /** false: over the limit, already answered 429 with Retry-After. */
  allow(name: OAuthLimitName, req: IncomingMessage, res: ServerResponse): boolean;
  readForm(req: IncomingMessage): Promise<URLSearchParams>;
  json(res: ServerResponse, status: number, body: Record<string, unknown>): void;
  oauthError(res: ServerResponse, status: number, error: string, description?: string): void;
  /** The client id of a token request: the client_id parameter or the Basic user part; equal when both are sent. Secrets ignored. */
  clientIdOf(req: IncomingMessage, form: URLSearchParams): string | null;
  /** Create the grant and its first tokens, and mark the client used, inside the caller's transaction. */
  newGrant(c: Q, row: { clientId: string; person: string; domain: string; scopes: Scope[]; resource: string }, now: Date): Promise<{ grant: GrantRow; tokens: IssuedTokens }>;
  sendTokens(res: ServerResponse, grant: GrantRow, tokens: IssuedTokens, now: Date): void;
  authFailed(reason: AuthFailReason, extra: Record<string, unknown>): void;
}

const b64urlSha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("base64url");

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The body as UTF-8 (body.ts: decoded once, MAX_BODY counts bytes). */
const readBody = (req: IncomingMessage): Promise<string> => readUtf8Body(req, MAX_BODY, () => new Refused(413, "the request body is too large"));

/** The Basic header's user part (RFC 6749 section 2.3.1: form-encoded), or null. */
function basicUser(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h || !/^basic /i.test(h)) return null;
  const decoded = Buffer.from(h.slice(6).trim(), "base64").toString("utf8");
  const i = decoded.indexOf(":");
  const user = i < 0 ? decoded : decoded.slice(0, i);
  try {
    return decodeURIComponent(user.replace(/\+/g, " ")) || null;
  } catch {
    return null;
  }
}

/**
 * The redirect URI policy (step 2): loopback over http on any port (127.0.0.1 or localhost), or https to a host listed
 * in web.mcp.redirect_hosts. No fragment, no user info.
 */
export function redirectAllowed(uri: string, redirectHosts: readonly string[]): boolean {
  if (uri.length > MAX_URI_LENGTH) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "http:") return u.hostname === "127.0.0.1" || u.hostname === "localhost";
  return u.protocol === "https:" && redirectHosts.includes(u.hostname);
}

export function oauthRoutes(o: OAuthOptions): McpRoutes {
  const { config, mcpDb: db, log, now } = o;
  const clockMs = () => now().getTime();
  const ipHashKey = o.ipHashKey ?? randomBytes(32);
  const limiters = Object.fromEntries(
    (Object.keys(OAUTH_IP_LIMITS) as OAuthLimitName[]).map((k) => [k, keyedLimiter(o.limits?.[k] ?? OAUTH_IP_LIMITS[k], clockMs)]),
  ) as Record<OAuthLimitName, KeyedLimiter>;

  const live = () => Boolean(config.web.mcp.enabled && config.web.auth && config.web.public_url);
  const auth = (): WebAuthConfig => {
    if (!config.web.auth) throw new Error("web.auth is not configured");
    return config.web.auth;
  };
  const publicUrl = () => config.web.public_url ?? "";
  const resourceUrl = () => `${publicUrl()}/mcp`;

  const json = (res: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache", ...headers }).end(JSON.stringify(body));
  };
  const oauthError = (res: ServerResponse, status: number, error: string, description?: string) => json(res, status, description ? { error, error_description: description } : { error });

  const allow = (name: OAuthLimitName, req: IncomingMessage, res: ServerResponse): boolean => {
    const ip = requestIp(req, o.cloudflareOn);
    const r = limiters[name](ip);
    if (r.ok) return true;
    log({ event: "mcp_rate_limited", endpoint: name, retry_after_s: r.retryAfterS });
    json(res, 429, { error: "rate_limited", error_description: "too many requests; retry later" }, { "Retry-After": String(r.retryAfterS) });
    return false;
  };

  const readForm = async (req: IncomingMessage) => new URLSearchParams(await readBody(req));

  const clientIdOf = (req: IncomingMessage, form: URLSearchParams): string | null => {
    const param = form.get("client_id");
    const basic = basicUser(req);
    if (param && basic && param !== basic) return null;
    return param || basic || null;
  };

  const authFailed = (reason: AuthFailReason, extra: Record<string, unknown>) => log({ event: "mcp_auth_failed", reason, ...extra });

  const newGrant: OAuthShared["newGrant"] = async (c, row, at) => {
    const grant = await createGrant(c, row, at, config.web.mcp);
    const tokens = await issueTokens(c, grant, at, config.web.mcp);
    await touchClient(c, row.clientId, at);
    return { grant, tokens };
  };

  const sendTokens = (res: ServerResponse, grant: GrantRow, tokens: IssuedTokens, at: Date) =>
    json(res, 200, {
      access_token: tokens.access,
      token_type: "Bearer",
      expires_in: Math.max(0, Math.floor((tokens.accessExpiresAt.getTime() - at.getTime()) / 1000)),
      refresh_token: tokens.refresh,
      scope: grant.scopes.join(" "),
    });

  const shared: OAuthShared = { config, db, log, now, sealer: o.sealer, auth, publicUrl, resourceUrl, allow, readForm, json, oauthError, clientIdOf, newGrant, sendTokens, authFailed };
  const device = deviceRoutes(shared);

  // ---------- metadata ----------

  const resourceMetadata = () => ({
    resource: resourceUrl(),
    authorization_servers: [publicUrl()],
    bearer_methods_supported: ["header"],
    resource_name: "highwater",
  });

  const serverMetadata = () => ({
    issuer: publicUrl(),
    authorization_endpoint: `${publicUrl()}/oauth/authorize`,
    token_endpoint: `${publicUrl()}/oauth/token`,
    registration_endpoint: `${publicUrl()}/oauth/register`,
    revocation_endpoint: `${publicUrl()}/oauth/revoke`,
    device_authorization_endpoint: `${publicUrl()}/oauth/device_authorization`,
    response_types_supported: ["code"],
    grant_types_supported: GRANT_TYPES,
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...AUTH_METHODS],
    scopes_supported: [...SCOPES],
  });

  // ---------- registration (step 2) ----------

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allow("register", req, res)) return;
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      if (e instanceof Refused) throw e;
      oauthError(res, 400, "invalid_client_metadata", "the body is not JSON");
      return;
    }
    const m = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const grantTypes = Array.isArray(m.grant_types) ? [...new Set(m.grant_types.filter((g): g is string => typeof g === "string" && GRANT_TYPES.includes(g)))] : ["authorization_code", "refresh_token"];
    if (!grantTypes.length) {
      oauthError(res, 400, "invalid_client_metadata", "no supported grant_types");
      return;
    }
    const uris = m.redirect_uris === undefined ? [] : m.redirect_uris;
    if (!Array.isArray(uris) || uris.length > MAX_REDIRECT_URIS || uris.some((u) => typeof u !== "string")) {
      oauthError(res, 400, "invalid_redirect_uri", `redirect_uris must be a list of at most ${MAX_REDIRECT_URIS} URIs`);
      return;
    }
    const redirectUris = uris as string[];
    // A redirect is needed unless the client only uses the device grant.
    if (!redirectUris.length && grantTypes.includes("authorization_code")) {
      oauthError(res, 400, "invalid_redirect_uri", "redirect_uris is required");
      return;
    }
    const bad = redirectUris.find((u) => !redirectAllowed(u, config.web.mcp.redirect_hosts));
    if (bad !== undefined) {
      oauthError(res, 400, "invalid_redirect_uri", "a redirect URI must be http loopback (127.0.0.1 or localhost) or https to an allowed host");
      return;
    }
    const name = typeof m.client_name === "string" && m.client_name.trim() ? m.client_name : "unnamed app";
    if (name.length > MAX_CLIENT_NAME) {
      oauthError(res, 400, "invalid_client_metadata", `client_name is longer than ${MAX_CLIENT_NAME} characters`);
      return;
    }
    // Echo a secret method the client asked for (every client is public: the secret is never stored or checked).
    const asked = m.token_endpoint_auth_method;
    const method = asked === "client_secret_basic" || asked === "client_secret_post" ? asked : "none";
    const at = now();
    const ipHash = createHmac("sha256", ipHashKey).update(`mcp-client-ip:${requestIp(req, o.cloudflareOn)}`).digest("hex");
    if ((await countClientsByIpHash(db, ipHash, new Date(at.getTime() - DAY_MS))) >= CLIENTS_PER_IP_PER_DAY) {
      log({ event: "mcp_rate_limited", endpoint: "register_cap" });
      json(res, 429, { error: "rate_limited", error_description: "too many clients registered from this address" }, { "Retry-After": "3600" });
      return;
    }
    const clientId = `hwc_${randomBytes(16).toString("base64url")}`;
    await insertClient(db, { clientId, name, redirectUris, grantTypes, registeredIpHash: ipHash, createdAt: at });
    log({ event: "mcp_register", client_id: clientId, auth_method: method, grant_types: grantTypes, redirect_hosts: [...new Set(redirectUris.map((u) => new URL(u).host))] });
    json(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(at.getTime() / 1000),
      client_secret: randomBytes(32).toString("base64url"),
      client_secret_expires_at: 0,
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ["code"],
      token_endpoint_auth_method: method,
    });
  }

  // ---------- authorize and consent (steps 3-5) ----------

  /** The step 3 checks that come before anything, in order; an unknown client or redirect never gets a redirect. */
  async function checkClient(res: ServerResponse, p: URLSearchParams): Promise<{ clientName: string; redirectUri: string } | null> {
    const client = await getClient(db, p.get("client_id") ?? "");
    if (!client) {
      sendPage(res, 400, "Unknown app", "This app is not registered here. Start the connection again from the app.");
      return null;
    }
    const redirectUri = p.get("redirect_uri") ?? "";
    // Registered, and still allowed by today's policy: a host removed from web.mcp.redirect_hosts gets no more codes.
    if (!client.redirectUris.includes(redirectUri) || !redirectAllowed(redirectUri, config.web.mcp.redirect_hosts)) {
      sendPage(res, 400, "Unknown redirect", "This address is not one the app registered. Start the connection again from the app.");
      return null;
    }
    return { clientName: client.name, redirectUri };
  }

  const backTo = (res: ServerResponse, redirectUri: string, params: Record<string, string | null>) => {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
    res.writeHead(302, { Location: u.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).end();
  };

  /** The remaining step 3 checks (redirect errors are safe now): S256 challenge, resource, scopes. */
  function checkRequest(p: URLSearchParams, user: WebUser): { error: string; description: string } | { scopes: Scope[]; challenge: string } {
    if (p.get("response_type") !== "code") return { error: "unsupported_response_type", description: "response_type must be code" };
    const challenge = p.get("code_challenge") ?? "";
    if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return { error: "invalid_request", description: "PKCE with code_challenge_method S256 is required" };
    if (p.get("resource") !== resourceUrl()) return { error: "invalid_target", description: "resource must be this server's /mcp URL" };
    const r = requestedScopes(p.get("scope"), { grantable: config.web.mcp.admin_scope_grantable, admin: isAdmin(user.email, auth()) });
    if ("error" in r) return { error: r.error, description: "a requested scope cannot be granted" };
    return { scopes: r.scopes, challenge };
  }

  const nonceFields = (person: string, p: URLSearchParams, scopes: Scope[]) => ({
    person,
    client_id: p.get("client_id") ?? "",
    redirect_uri: p.get("redirect_uri") ?? "",
    code_challenge: p.get("code_challenge") ?? "",
    resource: p.get("resource") ?? "",
    scope: scopes.join(" "),
    state: p.get("state") ?? "",
  });

  async function authorizeGet(req: IncomingMessage, res: ServerResponse, url: URL, user: WebUser): Promise<void> {
    if (!allow("authorize", req, res)) return;
    const p = url.searchParams;
    const client = await checkClient(res, p);
    if (!client) return;
    const checked = checkRequest(p, user);
    if ("error" in checked) {
      log({ event: "mcp_authorize", client_id: p.get("client_id"), outcome: checked.error, ...emailForLog(user.email) });
      backTo(res, client.redirectUri, { error: checked.error, error_description: checked.description, state: p.get("state") });
      return;
    }
    const fields = nonceFields(user.email, p, checked.scopes);
    const nonce = await signNonce(o.sealer, fields, CONSENT_TTL_S);
    const offered = offeredScopes(checked.scopes, { grantable: config.web.mcp.admin_scope_grantable, admin: isAdmin(user.email, auth()) });
    log({ event: "mcp_authorize", client_id: fields.client_id, outcome: "consent", scopes: checked.scopes, ...emailForLog(user.email) });
    const { person, ...hidden } = fields;
    sendConsent(res, {
      action: "/oauth/authorize",
      clientName: client.clientName,
      redirectHost: new URL(client.redirectUri).host,
      scopes: offered,
      person,
      hidden: { ...hidden, response_type: "code", code_challenge_method: "S256", nonce },
    });
  }

  async function authorizePost(req: IncomingMessage, res: ServerResponse, user: WebUser): Promise<void> {
    if (!allow("authorize", req, res)) return;
    const p = await readForm(req);
    const client = await checkClient(res, p);
    if (!client) return;
    // The scopes are re-checked against the person's role today (step 4), with the same rules as the GET.
    const checked = checkRequest(p, user);
    if ("error" in checked) {
      log({ event: "mcp_consent", client_id: p.get("client_id"), outcome: checked.error, ...emailForLog(user.email) });
      backTo(res, client.redirectUri, { error: checked.error, error_description: checked.description, state: p.get("state") });
      return;
    }
    const fields = nonceFields(user.email, p, checked.scopes);
    const opened = await openNonce(o.sealer, p.get("nonce") ?? undefined, fields);
    if (!opened.ok) {
      log({ event: "mcp_consent", client_id: fields.client_id, outcome: "bad_nonce", detail: opened.reason, ...emailForLog(user.email) });
      sendPage(res, 400, "Consent expired", "This consent page is stale or was not made for you. Start the connection again from the app.");
      return;
    }
    const offered = offeredScopes(checked.scopes, { grantable: config.web.mcp.admin_scope_grantable, admin: isAdmin(user.email, auth()) });
    const approved = approvedScopes(offered, p.getAll("scope_ok"));
    if (p.get("decision") !== "approve" || !approved.length) {
      log({ event: "mcp_consent", client_id: fields.client_id, outcome: "denied", ...emailForLog(user.email) });
      backTo(res, client.redirectUri, { error: "access_denied", state: p.get("state") });
      return;
    }
    const code = randomBytes(32).toString("base64url");
    const at = now();
    await insertAuthCode(db, {
      hash: hashToken(code),
      clientId: fields.client_id,
      person: user.email,
      domain: user.domain,
      scopes: approved,
      codeChallenge: checked.challenge,
      redirectUri: client.redirectUri,
      resource: fields.resource,
      expiresAt: new Date(at.getTime() + CODE_TTL_S * 1000),
    });
    log({ event: "mcp_consent", client_id: fields.client_id, outcome: "approved", scopes: approved, ...emailForLog(user.email) });
    backTo(res, client.redirectUri, { code, state: p.get("state") });
  }

  // ---------- token (steps 6 and 7) ----------

  async function exchangeCode(req: IncomingMessage, res: ServerResponse, form: URLSearchParams, clientId: string): Promise<void> {
    const at = now();
    const code = form.get("code") ?? "";
    try {
      const out = await inTransaction(db, log, "mcp code exchange", async (c) => {
        // The claim is the first statement; any failed check below throws, which rolls it back.
        const claimed = await claimAuthCode(c, hashToken(code), at);
        if (!claimed) throw new GrantFail("bad_code");
        if (claimed.clientId !== clientId) throw new GrantFail("wrong_client");
        if (form.get("redirect_uri") !== claimed.redirectUri) throw new GrantFail("bad_code");
        const verifier = form.get("code_verifier") ?? "";
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameText(b64urlSha256(verifier), claimed.codeChallenge)) throw new GrantFail("pkce_mismatch");
        const resource = form.get("resource");
        if (resource !== resourceUrl() || claimed.resource !== resourceUrl()) throw new GrantFail("wrong_resource");
        const made = await newGrant(c, { clientId, person: claimed.person, domain: claimed.domain, scopes: claimed.scopes, resource: claimed.resource }, at);
        return made;
      });
      log({ event: "mcp_token_issued", grant_type: "authorization_code", grant_id: out.grant.id, client_id: clientId, scopes: out.grant.scopes, ...emailForLog(out.grant.person) });
      sendTokens(res, out.grant, out.tokens, at);
    } catch (e) {
      if (!(e instanceof GrantFail)) throw e;
      authFailed(e.reason, { grant_type: "authorization_code", client_id: clientId });
      oauthError(res, 400, "invalid_grant");
    }
  }

  /** The step 8 grant checks, in order, then the token's own expiry (step 7: grant-level reasons come first). */
  function grantFailure(grant: GrantRow, tokenExpiresAt: Date, at: Date, resourceParam: string | null): AuthFailReason | null {
    const mcp = config.web.mcp;
    if (grant.revokedAt) return "revoked";
    if (at.getTime() >= grant.expiresAt.getTime()) return "grant_expired";
    if (grant.lastUsedAt.getTime() <= at.getTime() - mcp.idle_grant_days * DAY_MS) return "grant_idle";
    if (grant.resource !== resourceUrl() || (resourceParam != null && resourceParam !== grant.resource)) return "wrong_resource";
    const a = auth();
    if (denialFor({ emailVerified: true, domain: grant.domain }, a) || !isAuthorized(grant.person, a)) return "person_not_authorized";
    if (at.getTime() >= tokenExpiresAt.getTime()) return "expired";
    return null;
  }

  async function refresh(req: IncomingMessage, res: ServerResponse, form: URLSearchParams, clientId: string): Promise<void> {
    const at = now();
    const hash = hashToken(form.get("refresh_token") ?? "");
    type Out = { ok: { grant: GrantRow; tokens: IssuedTokens } } | { reuse: number };
    try {
      const out: Out = await inTransaction(db, log, "mcp refresh", async (c): Promise<Out> => {
        const claimed = await claimRefresh(c, hash, at);
        if (!claimed) {
          const seen = await lookupRefresh(c, hash);
          if (!seen) throw new GrantFail("unknown_token");
          // A used refresh token again: reuse (theft, or a racing copy). Revoke the whole grant and commit.
          await revokeGrant(c, seen.grantId, "refresh_reuse", at);
          return { reuse: seen.grantId };
        }
        const grant = await getGrant(c, claimed.grantId);
        if (!grant) throw new GrantFail("unknown_token");
        // The client first: a refresh token works only for the client it was issued to (the token stays unused).
        if (grant.clientId !== clientId) throw new GrantFail("wrong_client");
        const why = grantFailure(grant, claimed.expiresAt, at, form.get("resource"));
        if (why) throw new GrantFail(why);
        const tokens = await issueTokens(c, grant, at, config.web.mcp);
        await touchGrant(c, grant.id, at);
        await touchClient(c, grant.clientId, at);
        return { ok: { grant, tokens } };
      });
      if ("reuse" in out) {
        log({ event: "mcp_refresh_reuse", grant_id: out.reuse, client_id: clientId });
        oauthError(res, 400, "invalid_grant");
        return;
      }
      log({ event: "mcp_refresh", grant_id: out.ok.grant.id, client_id: clientId, ...emailForLog(out.ok.grant.person) });
      sendTokens(res, out.ok.grant, out.ok.tokens, at);
    } catch (e) {
      if (!(e instanceof GrantFail)) throw e;
      authFailed(e.reason, { grant_type: "refresh_token", client_id: clientId });
      oauthError(res, 400, "invalid_grant");
    }
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allow("token", req, res)) return;
    const form = await readForm(req);
    const clientId = clientIdOf(req, form);
    if (!clientId) {
      oauthError(res, 400, "invalid_request", "client_id is required, and must be the same in the body and the Basic header");
      return;
    }
    const grantType = form.get("grant_type");
    if (grantType === null || !GRANT_TYPES.includes(grantType)) {
      oauthError(res, 400, "unsupported_grant_type");
      return;
    }
    // A known client may use only the grant types it registered (an unknown one fails in the grant itself, as wrong_client).
    // refresh_token is the exception: every grant comes with a refresh token, so a client may always use the one it was
    // given (the refresh itself checks the token is that client's).
    const client = await getClient(db, clientId);
    if (client && grantType !== "refresh_token" && !client.grantTypes.includes(grantType)) {
      oauthError(res, 400, "unauthorized_client", `this client did not register the ${grantType} grant`);
      return;
    }
    if (grantType === "authorization_code") return exchangeCode(req, res, form, clientId);
    if (grantType === "refresh_token") return refresh(req, res, form, clientId);
    if (grantType === DEVICE_GRANT) return device.tokenGrant(res, form, clientId);
    oauthError(res, 400, "unsupported_grant_type");
  }

  // ---------- revocation ----------

  async function revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allow("revoke", req, res)) return;
    const form = await readForm(req);
    const hash = hashToken(form.get("token") ?? "");
    const access = await lookupAccess(db, hash);
    const grantId = access?.grant.id ?? (await lookupRefresh(db, hash))?.grantId ?? null;
    if (grantId != null) {
      const grant = access?.grant ?? (await getGrant(db, grantId));
      // A client named in the body or the Basic header must be the token's client; if both are sent they must agree
      // (clientIdOf is null then), as at the token endpoint. Nothing named: the token alone is enough.
      const named = Boolean(form.get("client_id") || basicUser(req));
      const sentClient = clientIdOf(req, form);
      // A token of another client is not revoked (RFC 7009 section 2.1); the answer is the same 200 either way.
      if (grant && (!named || sentClient === grant.clientId) && (await revokeGrant(db, grant.id, "client", now()))) {
        log({ event: "mcp_revoke", grant_id: grant.id, reason: "client", ...emailForLog(grant.person) });
      }
    }
    res.writeHead(200, { "Cache-Control": "no-store" }).end();
  }

  /** Answer a Refused or unexpected error the same way on every endpoint (never a stack). */
  async function guarded(res: ServerResponse, what: string, fn: () => Promise<void>): Promise<true> {
    try {
      await fn();
    } catch (e) {
      if (res.headersSent) {
        // Too late for an error answer: log it and close the connection so the client is not left waiting.
        log({ event: "mcp_oauth_error", endpoint: what, after_headers: true, ...errorFields(e) });
        res.destroy();
        return true;
      }
      if (e instanceof Refused) oauthError(res, e.status, "invalid_request", e.message);
      else {
        log({ event: "mcp_oauth_error", endpoint: what, ...errorFields(e) });
        oauthError(res, 500, "server_error");
      }
    }
    return true;
  }

  return {
    async public(req, res, url) {
      if (!live()) return false;
      const path = url.pathname;
      const method = req.method ?? "GET";
      if ((path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") && (method === "GET" || method === "HEAD")) {
        json(res, 200, resourceMetadata());
        return true;
      }
      if (path === "/.well-known/oauth-authorization-server" && (method === "GET" || method === "HEAD")) {
        json(res, 200, serverMetadata());
        return true;
      }
      if (method !== "POST") return false;
      if (path === "/oauth/register") return guarded(res, "register", () => register(req, res));
      if (path === "/oauth/token") return guarded(res, "token", () => token(req, res));
      if (path === "/oauth/revoke") return guarded(res, "revoke", () => revoke(req, res));
      if (path === "/oauth/device_authorization") return guarded(res, "device_authorization", () => device.authorization(req, res));
      return false;
    },
    async gated(req, res, url, user) {
      if (!live()) return false;
      const path = url.pathname;
      const method = req.method ?? "GET";
      if (path === "/oauth/authorize" && method === "GET") return guarded(res, "authorize", () => authorizeGet(req, res, url, user));
      if (path === "/oauth/authorize" && method === "POST") return guarded(res, "authorize", () => authorizePost(req, res, user));
      if (path === "/oauth/device" && (method === "GET" || method === "POST")) return guarded(res, "device", () => device.page(req, res, url, user));
      return false;
    },
  };
}
