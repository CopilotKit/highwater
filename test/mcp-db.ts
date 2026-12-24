/**
 * A fresh test database for the MCP tests, with the three real logins production uses:
 *   - owner: the URL's own login, the schema owner (the collector's role; runs migrations);
 *   - ro: `highwater_ro`, the web's read-only login, set up as docs/deploy.md does (default privileges before migrate);
 *   - mcp: `highwater_mcp`, the MCP login, with exactly its grants (spec section 9 rule 6, plus connect and schema usage).
 * Roles are cluster-wide: they are created when missing and never dropped or altered (every test database uses them).
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, migrate, type Db } from "../src/db.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

export const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

export const RO_ROLE = "highwater_ro";
export const MCP_ROLE = "highwater_mcp";
/** Placeholder test passwords (the test Postgres trusts local logins; CI does too). */
const PASSWORDS: Record<string, string> = { [RO_ROLE]: "hw-ro-test-password", [MCP_ROLE]: "hw-mcp-test-password" };

/** The seven MCP tables (migration 016). */
export const MCP_TABLES = ["mcp_client", "mcp_auth_code", "mcp_device_code", "mcp_grant", "mcp_token", "mcp_audit", "mcp_action_request"] as const;
/** The sequences highwater_mcp may use. */
export const MCP_SEQUENCES = ["mcp_grant_id_seq", "mcp_audit_id_seq", "mcp_action_request_id_seq"] as const;

export interface McpDb {
  owner: Db;
  ro: Db;
  mcp: Db;
  urls: { owner: string; ro: string; mcp: string };
  close(): Promise<void>;
}

/** `url` with another login (and its placeholder password). */
export function withLogin(url: string, role: string): string {
  const u = new URL(url);
  u.username = role;
  u.password = PASSWORDS[role] ?? "";
  return u.toString();
}

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

/**
 * Drop and recreate schema public in the `_test` database `url`, migrate it as production does and return a pool per
 * login. The caller closes it.
 */
export async function freshMcpDb(url: string): Promise<McpDb> {
  refuseUnlessTestDatabase(url);
  const owner = connect(url);
  try {
    await owner.query("drop schema if exists public cascade; create schema public");
    for (const role of [RO_ROLE, MCP_ROLE]) {
      await owner.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then create role ${role} login password '${PASSWORDS[role]}'; end if; end $$`);
    }
    const db = (await owner.query<{ db: string }>("select current_database() as db")).rows[0].db;
    // The web's read-only login as docs/deploy.md sets it up, before the tables exist: so the default privilege gives it
    // select on every table a migration creates, as in production, and migration 016's revoke is what takes it back.
    await owner.query(`grant connect on database ${quoteIdent(db)} to ${RO_ROLE}`);
    await owner.query(`grant usage on schema public to ${RO_ROLE}`);
    await owner.query(`alter default privileges in schema public grant select on tables to ${RO_ROLE}`);
    // No revoke here: what keeps highwater_ro out of mcp_* is migration 016 alone (test/mcp-migration.test.ts proves it).
    await migrate(owner, MIGRATIONS);
    // highwater_mcp: connect and schema usage (plan drift item 13), then exactly section 9 rule 6.
    await owner.query(`grant connect on database ${quoteIdent(db)} to ${MCP_ROLE}`);
    await owner.query(`grant usage on schema public to ${MCP_ROLE}`);
    // As docs/deploy.md: the audit log is append-only (insert only); the other mcp_* tables get select, insert, update.
    await owner.query(`grant select, insert, update on ${MCP_TABLES.filter((t) => t !== "mcp_audit").join(", ")} to ${MCP_ROLE}`);
    await owner.query(`grant insert on mcp_audit to ${MCP_ROLE}`);
    await owner.query(`grant usage on sequence ${MCP_SEQUENCES.join(", ")} to ${MCP_ROLE}`);
  } catch (e) {
    await owner.end();
    throw e;
  }
  const urls = { owner: url, ro: withLogin(url, RO_ROLE), mcp: withLogin(url, MCP_ROLE) };
  const ro = connect(urls.ro);
  const mcp = connect(urls.mcp);
  return {
    owner,
    ro,
    mcp,
    urls,
    async close() {
      await Promise.all([ro.end(), mcp.end(), owner.end()]);
    },
  };
}
