import type { WebAuthConfig } from "../config/index.ts";
import { normalizeEmail } from "../email.ts";

/** What the identity provider vouched for, from a verified ID token. */
export interface Identity {
  sub: string;
  email: string;
  emailVerified: boolean;
  /** The provider's hosted (Workspace) domain claim, lowercased; null for a personal account. */
  domain: string | null;
}

/** Who may use the site and who is an admin: web.auth's two lists, or local mode's fixed ones (auth/local.ts). */
export type AccessLists = Pick<WebAuthConfig, "authorized_users" | "authorized_admins">;

export type Denial = "unverified_email" | "wrong_domain";

/**
 * Who may sign in: the one home for sign-in rules. Checked at callback and again on every request, so a
 * config change takes effect without waiting for sessions to expire. Who may then use the site is isAuthorized.
 */
export function denialFor(id: Pick<Identity, "emailVerified" | "domain">, auth: WebAuthConfig): Denial | null {
  if (!id.emailVerified) return "unverified_email";
  // The hosted-domain claim, never the email suffix: anyone can have an address at a domain they do not control.
  if (!id.domain || !auth.allowed_domains.includes(id.domain)) return "wrong_domain";
  return null;
}

/**
 * Authorized to use the site once signed in: SSO authenticates, web.auth.authorized_users authorizes. Being in
 * authorized_admins does not authorize anyone: an admin must be in authorized_users too. Exact match on the
 * normalized email; checked on every request.
 */
export function isAuthorized(email: string, auth: AccessLists): boolean {
  const e = normalizeEmail(email);
  return e !== "" && auth.authorized_users.includes(e);
}

/**
 * An admin: authorized (isAuthorized) and in web.auth.authorized_admins, so they also see the admin-only parts of the
 * dashboard. Exact match on the normalized email.
 */
export function isAdmin(email: string, auth: AccessLists): boolean {
  const e = normalizeEmail(email);
  return isAuthorized(e, auth) && auth.authorized_admins.includes(e);
}

/** authorized_admins not in authorized_users: a config mistake (they cannot sign in at all). Their count, for the startup warning. */
export function unauthorizedAdmins(auth: WebAuthConfig): number {
  return auth.authorized_admins.filter((e) => !auth.authorized_users.includes(e)).length;
}
