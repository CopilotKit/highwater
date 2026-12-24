import { createHash } from "node:crypto";
import { EncryptJWT, jwtDecrypt, type JWTPayload } from "jose";
import { PRODUCT } from "../name.ts";

/** Cookies on a request, by name. */
export function readCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

/**
 * A Set-Cookie value. Always host-only (no Domain), Path=/, HttpOnly and SameSite=Lax (Lax lets the
 * provider's top-level redirect back to /auth/callback carry the login cookie). maxAge 0 deletes it.
 */
export function cookie(name: string, value: string, o: { maxAgeSeconds: number; secure: boolean }): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(o.maxAgeSeconds))}${o.secure ? "; Secure" : ""}`;
}

/** What a sealed cookie is for. A login cookie can never pass as a session, and the other way round; "denied" names a signed-in user authorized_users does not list (never a session); "consent" is an MCP consent or grants-page nonce (mcp/nonce.ts). */
export type Purpose = "login" | "session" | "denied" | "consent";

/**
 * Cookie values sealed with the session secret (JWE, dir + A256GCM via jose): the browser can neither read
 * nor change them. Each carries its purpose (audience) and expiry; open() returns null for anything else.
 */
export class Sealer {
  private readonly key: Uint8Array;
  constructor(secret: string) {
    // A256GCM needs exactly 32 bytes; any secret of at least 32 characters maps to one.
    this.key = createHash("sha256").update(secret).digest();
  }

  seal(payload: Record<string, unknown>, purpose: Purpose, ttlSeconds: number): Promise<string> {
    return new EncryptJWT(payload)
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setIssuer(PRODUCT)
      .setAudience(purpose)
      .setIssuedAt()
      .setExpirationTime(`${Math.floor(ttlSeconds)}s`)
      .encrypt(this.key);
  }

  /** The payload, or a reason it was refused (the jose error code: expired, tampered, wrong purpose). */
  async open(value: string | undefined, purpose: Purpose): Promise<{ payload: JWTPayload } | { refused: string }> {
    if (!value) return { refused: "missing" };
    try {
      const { payload } = await jwtDecrypt(value, this.key, { issuer: PRODUCT, audience: purpose });
      return { payload };
    } catch (e) {
      const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "invalid";
      return { refused: code };
    }
  }
}
