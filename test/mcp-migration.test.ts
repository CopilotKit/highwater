/**
 * Migration 016 (the MCP tables) on real Postgres with the real logins: highwater_ro, which the production default
 * privilege gives select on every new table, cannot read any mcp_* table; highwater_mcp can use them and nothing else;
 * and the migration still applies on an install without highwater_ro.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { connect, type Db } from "../src/db.ts";
import { freshMcpDb, MCP_TABLES, MIGRATIONS, RO_ROLE, type McpDb } from "./mcp-db.ts";

const URL_ = process.env.TEST_DATABASE_URL;

const codeOf = (e: unknown) => (e instanceof Error && "code" in e ? e.code : undefined);

/** The SQLSTATE `q` fails with, or "ok". */
async function outcome(db: Db, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await db.query(sql, params);
    return "ok";
  } catch (e) {
    return String(codeOf(e) ?? "error");
  }
}

describe("migration 016 (mcp tables) on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let t: McpDb;
  const at = new Date("2026-12-23T18:00:00.000Z");
  const later = new Date("2026-12-23T18:01:00.000Z");

  before(async () => {
    t = await freshMcpDb(URL_!);
  });
  after(async () => {
    await t?.close();
  });

  it("highwater_ro still reads spend tables through the default privilege (the setup the revoke must beat)", async () => {
    for (const table of ["spend_fact", "alert", "card_charge"]) assert.equal(await outcome(t.ro, `select 1 from ${table} limit 1`), "ok", table);
  });

  it("highwater_ro cannot read any mcp_* table (42501)", async () => {
    const got = Object.fromEntries(await Promise.all(MCP_TABLES.map(async (table) => [table, await outcome(t.ro, `select 1 from ${table} limit 1`)])));
    assert.deepEqual(got, Object.fromEntries(MCP_TABLES.map((table) => [table, "42501"])));
  });

  it("highwater_mcp can insert, select and update each mcp_* table (mcp_audit: insert only)", async () => {
    const m = t.mcp;
    await m.query("insert into mcp_client (client_id, name, redirect_uris, created_at) values ('c1', 'test client', array['http://127.0.0.1/cb'], $1)", [at]);
    await m.query(
      `insert into mcp_auth_code (hash, client_id, person, domain, scopes, code_challenge, redirect_uri, resource, expires_at)
       values ('\\x01', 'c1', 'avery@example.com', 'example.com', array['highwater:read'], 'challenge', 'http://127.0.0.1/cb', 'http://127.0.0.1/mcp', $1)`,
      [later],
    );
    await m.query(
      `insert into mcp_device_code (hash, user_code, client_id, scopes, resource, expires_at)
       values ('\\x02', 'ABCD-EFGH', 'c1', array['highwater:read'], 'http://127.0.0.1/mcp', $1)`,
      [later],
    );
    const g = await m.query<{ id: number }>(
      `insert into mcp_grant (client_id, person, domain, scopes, resource, created_at, expires_at, last_used_at)
       values ('c1', 'avery@example.com', 'example.com', array['highwater:read'], 'http://127.0.0.1/mcp', $1, $2, $1) returning id`,
      [at, later],
    );
    const grant = g.rows[0].id;
    await m.query("insert into mcp_token (hash, grant_id, kind, expires_at) values ('\\x03', $1, 'access', $2)", [grant, later]);
    await m.query("insert into mcp_audit (at, grant_id, client_id, person, tool, outcome, ran, delivered, ms) values ($1, $2, 'c1', 'avery@example.com', 'spend_summary', 'ok', true, true, 5)", [at, grant]);
    await m.query("insert into mcp_action_request (at, grant_id, action, state) values ($1, $2, 'collect', 'queued')", [at, grant]);
    for (const table of MCP_TABLES) {
      // mcp_audit is counted as the owner: highwater_mcp only appends to it.
      const n = await (table === "mcp_audit" ? t.owner : m).query<{ n: number }>(`select count(*)::int as n from ${table}`);
      assert.equal(n.rows[0].n, 1, table);
    }
    await m.query("update mcp_client set last_used_at = $1", [later]);
    await m.query("update mcp_auth_code set used_at = $1", [later]);
    await m.query("update mcp_device_code set last_polled_at = $1", [later]);
    await m.query("update mcp_grant set last_used_at = $1", [later]);
    await m.query("update mcp_token set used_at = $1", [later]);
    await m.query("update mcp_action_request set state = 'done', finished_at = $1", [later]);
  });

  it("highwater_mcp inserts an mcp_audit row with ran and delivered, and cannot delete it (42501)", async () => {
    const m = t.mcp;
    // No returning: highwater_mcp has no select on mcp_audit (append-only); the row is read back as the owner.
    await m.query("insert into mcp_audit (at, client_id, person, tool, outcome, ran, delivered, ms) values ($1, 'c1', 'avery@example.com', 'r6_ran_delivered', 'error', true, false, 5)", [at]);
    const r = await t.owner.query<{ id: string; ran: boolean; delivered: boolean }>("select id, ran, delivered from mcp_audit where tool = 'r6_ran_delivered'");
    assert.deepEqual([r.rows[0].ran, r.rows[0].delivered], [true, false]);
    assert.equal(await outcome(m, "delete from mcp_audit where id = $1", [r.rows[0].id]), "42501");
    // ran and delivered have no default: a row without them is refused.
    assert.equal(await outcome(m, "insert into mcp_audit (at, tool, outcome, ms) values ($1, 'spend_summary', 'ok', 5)", [at]), "23502");
  });

  it("mcp_audit is append-only for highwater_mcp: insert works, update, delete and select are refused (42501)", async () => {
    const m = t.mcp;
    assert.equal(await outcome(m, "insert into mcp_audit (at, tool, outcome, ran, delivered, ms) values ($1, 'r6_append_only', 'ok', true, true, 5)", [at]), "ok");
    assert.equal((await t.owner.query("select 1 from mcp_audit where tool = 'r6_append_only'")).rows.length, 1, "the row was written");
    assert.deepEqual(
      [await outcome(m, "update mcp_audit set rows = 2"), await outcome(m, "delete from mcp_audit"), await outcome(m, "select 1 from mcp_audit limit 1")],
      ["42501", "42501", "42501"],
    );
  });

  it("highwater_mcp cannot read spend, alert or card tables (42501)", async () => {
    for (const table of ["spend_fact", "alert", "card_charge"]) assert.equal(await outcome(t.mcp, `select 1 from ${table} limit 1`), "42501", table);
  });

  // Last: it replaces the schema. Roles are cluster-wide, so highwater_ro is never dropped; a name that is never created
  // stands in for it, which runs the pg_roles guard on the real Postgres.
  it("applies when the revoke target role does not exist", async () => {
    const absent = `hw_ro_absent_${randomBytes(6).toString("hex")}_test`;
    const sql = (await readFile(join(MIGRATIONS, "016_mcp.sql"), "utf8")).replaceAll(RO_ROLE, absent);
    assert.ok(sql.includes(absent), "the migration names the read-only role");
    assert.equal((await t.owner.query("select 1 from pg_roles where rolname = $1", [absent])).rows.length, 0);
    await t.owner.query("drop schema if exists public cascade; create schema public");
    const owner = connect(URL_!);
    const c = await owner.connect();
    try {
      await c.query("begin");
      await c.query(sql);
      await c.query("commit");
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
      await owner.end();
    }
    for (const table of MCP_TABLES) assert.ok((await t.owner.query<{ r: string | null }>("select to_regclass($1)::text as r", [`public.${table}`])).rows[0].r, table);
  });
});
