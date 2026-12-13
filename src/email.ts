/**
 * An email address as the access lists match it: trimmed and lowercased. The one home for that rule, shared by the
 * config (web.auth.authorized_users, web.auth.authorized_admins) and the sign-in policy (auth/policy.ts) that checks a claim against them.
 */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
