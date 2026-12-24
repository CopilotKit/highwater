/**
 * createMcp (the startup wiring in src/mcp/index.ts) keys mcp_client.registered_ip_hash from the session secret, so the
 * per-IP daily registration cap still counts clients registered before a restart. Real Postgres, real HTTP, real gate:
 * two createMcp instances with the same session secret stand in for two process starts.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, describe, test } from "node:test";
import { createMcp, type Mcp } from "../src/mcp/index.ts";
import { mcpBase, mountGated, registerClient, type McpTarget } from "./mcp-helpers.ts";
import { SESSION_SECRET } from "./web-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const open: McpTarget[] = [];
after(async () => {
  for (const t of open.splice(0)) await t.close();
});

describe("MCP startup wiring: registered_ip_hash key", { skip: !DB ? "TEST_DATABASE_URL not set" : false }, () => {
  test("two starts with the same session secret store the same registered_ip_hash for one address", async () => {
    const base = await mcpBase({ dbUrl: DB ?? "" });
    const start = (): Mcp => createMcp({ config: base.config, wiring: { db: base.mcp, readDb: base.ro, tools: [], sessionSecret: SESSION_SECRET }, log: base.log, now: base.now, cloudflareOn: false });
    let current = start();
    const t = await mountGated(base, [{ public: (req, res, url) => current.public(req, res, url), gated: (req, res, url, user) => current.gated(req, res, url, user) }]);
    open.push(t);

    const first = await registerClient(t);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    current = start(); // a restart: fresh routes, same secret
    const second = await registerClient(t);
    assert.equal(second.status, 201, JSON.stringify(second.body));

    const rows = (await base.owner.query<{ id: string; h: string }>("select client_id as id, registered_ip_hash as h from mcp_client where client_id = any($1)", [[first.body.client_id, second.body.client_id]])).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].h, rows[1].h, "both starts hash the address the same, so the daily cap counts across restarts");
    assert.notEqual(rows[0].h, createHash("sha256").update("127.0.0.1").digest("hex"), "the hash is keyed");
  });
});
