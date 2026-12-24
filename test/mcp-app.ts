/**
 * The MCP real-surface app (S09 owns it; T1–T6 and S15 build on it): mcpBase (test/mcp-helpers.ts: a fresh test
 * database with the three real logins, the fake OIDC issuer, the live parsed config, the real login gate, a movable
 * clock) plus the real startWeb with MCP wiring: /mcp, the OAuth endpoints and /grants exactly as production routes
 * them. The server, the tools and the test all see one config object, built from the test's YAML. Returns the S08
 * McpTarget shape, so sdkClient, oauthOnly, deviceFlow and rawToken work against it unchanged.
 */
import type { Server } from "node:http";
import type { SpendConfig, WebMcpConfig } from "../src/config/index.ts";
import type { Db } from "../src/db.ts";
import { mcpReadPool } from "../src/mcp/read.ts";
import type { McpTool } from "../src/mcp/types.ts";
import { startWeb } from "../src/web.ts";
import { mcpBase, type McpTarget } from "./mcp-helpers.ts";
import { SESSION_SECRET } from "./web-helpers.ts";

export interface McpAppOptions {
  /** A `_test` database URL (its schema is dropped and rebuilt). */
  dbUrl: string;
  /** The base config text (default: the fixture; DASH_YAML plus additions when a test seeds seedDashboard). */
  yaml?: string;
  /** Extra lines inside the `web:` block (indented two spaces). */
  extraWeb?: string;
  /** web.auth.authorized_users (default: the admin and the regular person). */
  people?: string[];
  /** web.auth.authorized_admins (default: the admin). */
  admins?: string[];
  /** web.mcp settings over the defaults (mcpBase sets enabled: true and admin_scope_grantable: true unless given). */
  mcp?: Partial<WebMcpConfig>;
  /** The tools, built from the app's own parsed config (default: none). */
  tools?: (config: SpendConfig) => McpTool[];
}

export interface McpApp extends McpTarget {
  /** The live config object the server reads (tests mutate config.web.auth). */
  config: SpendConfig;
  /** The schema owner pool, for seeding and assertions. */
  owner: Db;
  server: Server;
}

export async function mcpApp(o: McpAppOptions): Promise<McpApp> {
  const base = await mcpBase({ dbUrl: o.dbUrl, yaml: o.yaml, extraWeb: o.extraWeb, people: o.people, admins: o.admins, mcp: o.mcp });
  const tools = (o.tools ?? (() => []))(base.config);
  // The MCP read pool as production builds it: highwater_ro with a 5 s statement timeout.
  const readDb = mcpReadPool(base.urls.ro, base.log);
  const server = startWeb({
    config: base.config,
    db: base.ro,
    port: base.port,
    log: base.log,
    auth: base.auth,
    now: base.now,
    mcp: { db: base.mcp, readDb, tools, sessionSecret: SESSION_SECRET },
  });
  await new Promise((r) => server.once("listening", r));
  return {
    url: base.publicUrl,
    publicUrl: base.publicUrl,
    base,
    config: base.config,
    owner: base.owner,
    server,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await readDb.end();
      await base.close();
    },
  };
}
