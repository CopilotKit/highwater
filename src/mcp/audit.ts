import { createHmac } from "node:crypto";
import type { AuditKind, McpTool } from "./types.ts";

/**
 * The audit projection of tool arguments (spec section 9 rule 7): what mcp_audit and the mcp_call log may hold. A
 * `keep` argument (enum, month, day, numeric id, boolean) is kept as given; a `text` argument (any free text, e.g. a
 * search or an admin filter) becomes { len, hmac }: HMAC-SHA256 under a key derived from WEB_SESSION_SECRET, so equal
 * values can be grouped but not read. A tool cannot be registered without a projection for every input field.
 */

const AUDIT_LABEL = "highwater mcp audit v1";

/** The audit HMAC key: derived from the session secret with a fixed label (never the secret itself). */
export function auditKeyFrom(sessionSecret: string): Buffer {
  return createHmac("sha256", sessionSecret).update(AUDIT_LABEL, "utf8").digest();
}

/** One free-text value as its length and HMAC. */
export function textProjection(value: unknown, key: Buffer): { len: number; hmac: string } {
  const s = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return { len: s.length, hmac: createHmac("sha256", key).update(s, "utf8").digest("hex") };
}

/** The projection of `input` (already validated, or each field checked on its own) under the tool's `audit` kinds. */
export function projectArgs(audit: Record<string, AuditKind>, input: Record<string, unknown>, key: Buffer): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    const kind = Object.hasOwn(audit, k) ? audit[k] : undefined;
    // An argument without a declared kind is never kept (registerGuard makes this unreachable for declared fields).
    out[k] = kind === "keep" ? v : textProjection(v, key);
  }
  return out;
}

/** Throws when a tool lacks an audit projection for any input field (or declares one for a field it does not have). */
export function registerGuard(tool: Pick<McpTool, "name" | "input" | "audit">): void {
  const fields = Object.keys(tool.input);
  const missing = fields.filter((f) => !Object.hasOwn(tool.audit, f));
  if (missing.length) throw new Error(`mcp tool ${tool.name}: no audit projection for ${missing.join(", ")}`);
  const extra = Object.keys(tool.audit).filter((f) => !fields.includes(f));
  if (extra.length) throw new Error(`mcp tool ${tool.name}: audit projection for unknown fields ${extra.join(", ")}`);
  for (const [f, kind] of Object.entries(tool.audit)) if (kind !== "keep" && kind !== "text") throw new Error(`mcp tool ${tool.name}: bad audit kind for ${f}`);
}
