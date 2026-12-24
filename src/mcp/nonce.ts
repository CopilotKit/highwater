import type { Sealer } from "../auth/cookies.ts";

/**
 * A nonce for the consent page and the grants page: sealed with the session secret (Sealer, purpose "consent"), so it
 * can never pass as a login or session cookie. It binds the signed-in person and the given fields (the authorize
 * request's parameters, or a grant id): it opens only for the same person with exactly the same fields, before `ttlS`.
 */
export type NonceFields = { person: string } & Record<string, string>;

export function signNonce(sealer: Sealer, fields: NonceFields, ttlS: number): Promise<string> {
  return sealer.seal({ f: fields }, "consent", ttlS);
}

export async function openNonce(sealer: Sealer, value: string | undefined, fields: NonceFields): Promise<{ ok: true } | { ok: false; reason: string }> {
  const r = await sealer.open(value, "consent");
  if ("refused" in r) return { ok: false, reason: r.refused };
  const got = r.payload.f;
  if (!got || typeof got !== "object" || Array.isArray(got)) return { ok: false, reason: "mismatch" };
  const g = got as Record<string, unknown>;
  const keys = Object.keys(fields);
  const same = Object.keys(g).length === keys.length && keys.every((k) => g[k] === fields[k]);
  return same ? { ok: true } : { ok: false, reason: "mismatch" };
}
