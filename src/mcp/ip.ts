import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { clientIp } from "../cloudflare.ts";

/**
 * Railway's edge sets X-Real-IP to the client's address on every request it forwards (Railway docs, Networking >
 * Public networking > Specs & limits: "X-Real-IP for identifying client's remote IP"; checked Dec 23, 2026). It is
 * used instead of X-Forwarded-For, whose leftmost entry the client can set.
 */
const RAILWAY_CLIENT_IP_HEADER = "x-real-ip";

/**
 * The client address for MCP rate limits and registered_ip_hash, never a value the client chooses. With the Cloudflare
 * origin lock on: clientIp (CF-Connecting-IP only after the origin secret passed, else the socket peer). Off: Railway's
 * X-Real-IP when it is an IP address, else the socket peer.
 */
export function requestIp(req: IncomingMessage, cloudflareOn: boolean): string {
  const peer = req.socket.remoteAddress ?? "";
  if (cloudflareOn) return clientIp(req) ?? peer;
  const real = req.headers[RAILWAY_CLIENT_IP_HEADER];
  return typeof real === "string" && isIP(real.trim()) ? real.trim() : peer;
}
