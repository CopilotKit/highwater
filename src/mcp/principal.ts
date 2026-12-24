import { denialFor, isAdmin, isAuthorized } from "../auth/policy.ts";
import type { SpendConfig } from "../config/index.ts";
import { hashToken, lookupAccess, markGrantUsed, type GrantRow, type Q } from "./store.ts";
import type { AuthFailReason, Principal, Scope } from "./types.ts";

/**
 * Who an /mcp call is (spec section 7 step 8). The access token is looked up by hash and kind only; every other
 * condition is checked here, in a fixed order, so the reason can be logged: grant-level conditions (revoked, absolute
 * expiry, idle expiry, resource, the person's policy today) come before the token's own expiry. The admin and operate
 * flags are computed on every call from the grant's scopes and today's config, never from the token alone. Every time
 * comparison uses the app clock `now`. config.web.auth is read at call time (the live object).
 */

const DAY_MS = 24 * 60 * 60_000;

export type Resolved = { ok: Principal } | { fail: AuthFailReason; grantId?: number };

/** The bearer token of an Authorization header, or null. */
export function bearerOf(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : null;
}

/** The effective flags: a scope counts only while the person is an admin today. isAdmin never denies the call. */
export function flagsFor(scopes: readonly Scope[], person: string, config: SpendConfig): { admin: boolean; operate: boolean } {
  const auth = config.web.auth;
  const admin = auth ? isAdmin(person, auth) : false;
  return { admin: admin && scopes.includes("highwater:admin"), operate: admin && scopes.includes("highwater:operate") };
}

/** The step 8 checks in order; null when the grant and token are good now. */
export function failureOf(grant: GrantRow, tokenExpiresAt: Date, config: SpendConfig, now: Date): AuthFailReason | null {
  const mcp = config.web.mcp;
  const at = now.getTime();
  if (grant.revokedAt) return "revoked";
  if (at >= grant.expiresAt.getTime()) return "grant_expired";
  if (grant.lastUsedAt.getTime() <= at - mcp.idle_grant_days * DAY_MS) return "grant_idle";
  if (grant.resource !== `${config.web.public_url ?? ""}/mcp`) return "wrong_resource";
  const auth = config.web.auth;
  if (!auth || denialFor({ emailVerified: true, domain: grant.domain }, auth) || !isAuthorized(grant.person, auth)) return "person_not_authorized";
  if (at >= tokenExpiresAt.getTime()) return "expired";
  return null;
}

/** Resolve a bearer token to a principal (and mark its grant used, at most once a minute), or the reason it fails. */
export async function resolvePrincipal(db: Q, config: SpendConfig, bearer: string | null, now: Date): Promise<Resolved> {
  if (!bearer) return { fail: "no_token" };
  const found = await lookupAccess(db, hashToken(bearer));
  if (!found) return { fail: "unknown_token" };
  const { grant } = found;
  const why = failureOf(grant, found.expiresAt, config, now);
  if (why) return { fail: why, grantId: grant.id };
  await markGrantUsed(db, grant.id, now);
  const flags = flagsFor(grant.scopes, grant.person, config);
  return { ok: { person: grant.person, clientId: grant.clientId, grantId: grant.id, scopes: grant.scopes, ...flags } };
}

/** Whether the principal may run a tool of `scope` (and, for an admin-only tool, has the effective admin flag). */
export function mayRun(p: Principal, tool: { scope: Scope; adminOnly: boolean }): boolean {
  if (tool.adminOnly && !p.admin) return false;
  if (tool.scope === "highwater:admin") return p.admin;
  if (tool.scope === "highwater:operate") return p.operate;
  return p.scopes.includes("highwater:read");
}
