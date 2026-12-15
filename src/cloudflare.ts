import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { ConfigError } from "./config/schema.ts";

/**
 * The origin lock for a web service behind Cloudflare. The host (Railway) answers anyone who connects to it directly with
 * the right Host header, so the web service itself refuses requests that did not come through Cloudflare: Cloudflare
 * adds X-Origin-Auth (a shared secret, set by a request header transform rule) to every request it forwards.
 *
 *   HIGHWATER_CLOUDFLARE unset, empty or 0: off, exactly as without it (no check, CF-Connecting-IP never read)
 *   HIGHWATER_CLOUDFLARE=1: enforce. A request without the right X-Origin-Auth is answered 403
 *   HIGHWATER_CLOUDFLARE=log: watch only. Such a request is served, and logged as it would be refused (would_block)
 *
 * Any other value, or 1 or log without HIGHWATER_CLOUDFLARE_SECRET, stops the web service at start: it never runs
 * unprotected by mistake. /livez and /healthz are exempt (the host's health checks do not pass through Cloudflare).
 * CF-Connecting-IP is the client address only on a request that carried the right X-Origin-Auth; from anyone else it
 * is ignored, since anyone can send it.
 */

export const CLOUDFLARE_ENV = "HIGHWATER_CLOUDFLARE";
export const CLOUDFLARE_SECRET_ENV = "HIGHWATER_CLOUDFLARE_SECRET";
export const ORIGIN_HEADER = "x-origin-auth";
const CONNECTING_IP_HEADER = "cf-connecting-ip";
/** The host's health checks reach the service directly, not through Cloudflare. */
export const ORIGIN_EXEMPT_PATHS: ReadonlySet<string> = new Set(["/livez", "/healthz"]);

export type CloudflareMode = "enforce" | "log";
export interface CloudflareLock {
  mode: CloudflareMode;
  secret: string;
}

/** The origin lock HIGHWATER_CLOUDFLARE asks for, or null when it is off. A ConfigError when it cannot be honored. */
export function cloudflareLock(env: Record<string, string | undefined>): CloudflareLock | null {
  const flag = (env[CLOUDFLARE_ENV] ?? "").trim();
  if (flag === "" || flag === "0") return null;
  if (flag !== "1" && flag !== "log") throw new ConfigError([{ path: `env ${CLOUDFLARE_ENV}`, message: `must be 0, 1 or log (got "${flag.slice(0, 20)}")` }]);
  const secret = (env[CLOUDFLARE_SECRET_ENV] ?? "").trim();
  if (!secret) throw new ConfigError([{ path: `env ${CLOUDFLARE_SECRET_ENV}`, message: `is not set: ${CLOUDFLARE_ENV}=${flag} needs it (the X-Origin-Auth value Cloudflare sends). Refusing to start unprotected` }]);
  return { mode: flag === "1" ? "enforce" : "log", secret };
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/** Is `header` exactly the secret? Both sides are hashed first, so the comparison takes the same time whatever the input. */
export function originAuthMatches(header: string | string[] | undefined, secret: string): boolean {
  const value = typeof header === "string" ? header : "";
  return timingSafeEqual(sha(value), sha(secret)) && secret.length > 0;
}

/** Each request the lock checked: true when it carried the right X-Origin-Auth. A request the lock never saw is absent. */
const checked = new WeakMap<IncomingMessage, boolean>();

/** Check one request's X-Origin-Auth, and remember the answer for clientIp. */
export function checkOrigin(req: IncomingMessage, lock: CloudflareLock): { ok: true } | { ok: false; reason: "no_header" | "wrong_header" } {
  const header = req.headers[ORIGIN_HEADER];
  const ok = originAuthMatches(header, lock.secret);
  checked.set(req, ok);
  return ok ? { ok } : { ok, reason: header == null ? "no_header" : "wrong_header" };
}

/**
 * The client address for logs, or undefined when the lock is off (no address is logged then, as before the lock).
 * CF-Connecting-IP only on a request that passed the check and only when it is an IP address; else the socket peer.
 */
export function clientIp(req: IncomingMessage): string | undefined {
  const passed = checked.get(req);
  if (passed === undefined) return undefined;
  const cf = req.headers[CONNECTING_IP_HEADER];
  if (passed && typeof cf === "string" && isIP(cf.trim())) return cf.trim();
  return req.socket.remoteAddress ?? "";
}
