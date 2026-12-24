import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Sealer } from "../auth/cookies.ts";
import type { WebUser } from "../auth/index.ts";
import type { SpendConfig } from "../config/index.ts";
import { auditKeyFrom } from "./audit.ts";
import { grantsRoutes } from "./grants.ts";
import { oauthRoutes } from "./oauth.ts";
import { mcpEndpoint } from "./server.ts";
import type { LogFn, McpWiring } from "./types.ts";

/**
 * The MCP inside highwater-web, as two route sets for startWeb: `public` (before the login gate: the OAuth metadata,
 * registration, token, revocation and device-authorization endpoints, and /mcp itself, which has its own bearer auth)
 * and `gated` (after the login gate: /oauth/authorize, /oauth/device and /grants). The consent and grants nonces are
 * sealed, and the audit and client-IP HMAC keys derived, from McpWiring.sessionSecret. With web.mcp.enabled false both answer false,
 * so every path falls through to the 404 / the login gate.
 */

export interface Mcp {
  public(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  gated(req: IncomingMessage, res: ServerResponse, url: URL, user: WebUser): Promise<boolean>;
}

export function createMcp(o: { config: SpendConfig; wiring: McpWiring; log: LogFn; now: () => Date; cloudflareOn: boolean }): Mcp {
  const { config, wiring, log, now } = o;
  const sealer = new Sealer(wiring.sessionSecret);
  const common = { config, mcpDb: wiring.db, log, now, sealer };
  // oauthRoutes also serves the device endpoints (one limiter set, one token response).
  // A stable key for mcp_client.registered_ip_hash (its own label, never the raw secret), so the per-IP daily
  // registration cap still matches rows written before a restart.
  const ipHashKey = createHmac("sha256", wiring.sessionSecret).update("mcp-client-ip", "utf8").digest();
  const oauth = oauthRoutes({ ...common, cloudflareOn: o.cloudflareOn, ipHashKey });
  const endpoint = mcpEndpoint({ config, wiring, log, now, auditKey: auditKeyFrom(wiring.sessionSecret), cloudflareOn: o.cloudflareOn });
  const grants = grantsRoutes(common);
  return {
    async public(req, res, url) {
      if (!config.web.mcp.enabled) return false;
      return (await oauth.public(req, res, url)) || (await endpoint(req, res, url));
    },
    async gated(req, res, url, user) {
      if (!config.web.mcp.enabled) return false;
      return (await oauth.gated(req, res, url, user)) || (await grants.gated(req, res, url, user));
    },
  };
}
