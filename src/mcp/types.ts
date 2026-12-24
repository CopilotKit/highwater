import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { SpendConfig } from "../config/index.ts";
import type { Db } from "../db.ts";

/** The contracts every MCP unit codes against: scopes, principals, tools and the wiring startWeb gets. */

export type Scope = "highwater:read" | "highwater:admin" | "highwater:operate";
export const SCOPES: readonly Scope[] = ["highwater:read", "highwater:admin", "highwater:operate"];

/** Why a token, code or grant was refused (logged and audited; never shown in more detail to the client). */
export type AuthFailReason =
  | "no_token"
  | "unknown_token"
  | "expired"
  | "revoked"
  | "grant_expired"
  | "grant_idle"
  | "person_not_authorized"
  | "wrong_resource"
  | "wrong_client"
  | "bad_code"
  | "pkce_mismatch";

/** How one tool call ended, as mcp_audit keeps it. */
export type ToolOutcome = "ok" | "denied_scope" | "rate_limited" | "bad_input" | "error";

/** The error codes a tool result may carry. */
export type ToolErrorCode = "not_found" | "bad_input" | "rate_limited" | "stale_data" | "internal" | "denied_scope";

/** The codes a tool's own run may refuse with: input it can only check at run time, or an id it does not find. */
export type ToolRefusal = "bad_input" | "not_found";

/**
 * Thrown by a tool's run to refuse with a fixed code. The server answers with the code alone and audits it as
 * bad_input; the error carries no message, so nothing from it can reach the client, the logs or the audit.
 */
export class ToolError extends Error {
  readonly code: ToolRefusal;
  constructor(code: ToolRefusal) {
    super(code);
    this.name = "ToolError";
    this.code = code;
  }
}

/** Who is calling: the person behind the grant, the client, and what the grant allows now. */
export interface Principal {
  person: string;
  clientId: string;
  grantId: number;
  scopes: Scope[];
  admin: boolean;
  operate: boolean;
}

export type LogFn = (m: Record<string, unknown>) => void;

/** How an argument is kept in mcp_audit and logs: as given, or as { len, hmac }. Every tool declares one per input field. */
export type AuditKind = "keep" | "text";

export interface ToolContext {
  principal: Principal;
  /** The app clock's time for this call: every MCP time comparison uses it, never the database's now(). */
  now: Date;
  config: SpendConfig;
  /** highwater_ro, statement_timeout=5000. */
  readDb: Db;
  /** highwater_mcp. */
  mcpDb: Db;
  log: LogFn;
}

export interface ToolResult {
  rows: number;
  truncated: boolean;
  data: Record<string, unknown>;
  /** true when the result holds admin-only fields. */
  admin: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  scope: Scope;
  adminOnly: boolean;
  /** The SDK's own registerTool inputSchema type; tools build it with `z` from "zod". */
  input: ZodRawShapeCompat;
  audit: Record<string, AuditKind>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  run(ctx: ToolContext, input: Record<string, unknown>): Promise<ToolResult>;
}

/** Every tool module exports one factory. A tool whose input or behavior depends on config reads it here, once, at build time. */
export type McpToolFactory = (config: SpendConfig) => McpTool;

export interface McpWiring {
  /** highwater_mcp. */
  db: Db;
  /** highwater_ro, statement_timeout=5000. */
  readDb: Db;
  tools: McpTool[];
  /** WEB_SESSION_SECRET: the MCP builds `new Sealer(sessionSecret)` for consent/grants nonces and derives the audit HMAC key from it. */
  sessionSecret: string;
}
