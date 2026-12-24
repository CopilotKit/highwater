/**
 * The audit row is written while the answer is held, before it goes out, so its `delivered` can only say the answer was
 * released to the connection. When that release fails after the row is written, the server appends a follow-up row
 * for the same call (same call_id, delivered false, outcome error) and logs mcp_undelivered with the stage. Over live
 * HTTP against the test Postgres:
 * - the client leaves while the row is being written: the first row (delivered true), a follow-up row, a log line;
 * - the held answer's replay fails: the follow-up row and a log line;
 * - the fixed 500's write fails (the client left while its row was written): the follow-up row and a log line;
 * - the client leaves while the per-grant 429's row is written: the 429 row (delivered true), a follow-up row, a log line;
 * - a normal ok call: exactly one row (with a call_id), no follow-up, no log line.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import type pg from "pg";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { McpTool } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
    for (const a of open.splice(0)) await a.close();
});

/** A read tool that returns n rows (default 2). */
const echoRows = (): McpTool => ({
    name: "echo_rows",
    description: "Test tool: returns n rows.",
    scope: "highwater:read",
    adminOnly: false,
    input: { n: z.number().int().min(0).max(100).optional() },
    audit: { n: "keep" },
    annotations: { readOnlyHint: true },
    async run(_ctx, input) {
        const n = typeof input.n === "number" ? input.n : 2;
        return { rows: n, truncated: false, data: { rows: Array.from({ length: n }, (_, i) => ({ i })) }, admin: false };
    },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
    const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [echoRows()], ...o });
    open.push(a);
    return a;
}

interface Row {
    tool: string;
    outcome: string;
    ran: boolean;
    delivered: boolean;
    call_id?: string;
}
/** Every row, read as jsonb so a missing column reads as undefined (never a query error). */
const audits = async (a: McpApp): Promise<Row[]> => (await a.owner.query<{ r: Row }>("select to_jsonb(m) as r from mcp_audit m order by id")).rows.map((x) => x.r);

async function rowsWhenWritten(a: McpApp, n: number): Promise<Row[]> {
    for (let i = 0; i < 100; i++) {
        const rows = await audits(a);
        if (rows.length >= n) return rows;
        await sleep(30);
    }
    return audits(a);
}

const call = (id: number, params: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params });

async function post(a: McpApp, token: string, text: string, signal?: AbortSignal): Promise<{ status: number; text: string }> {
    try {
        const r = await fetch(`${a.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
            body: text,
            signal: signal ?? AbortSignal.timeout(5000),
        });
        try {
            return { status: r.status, text: await r.text() };
        } catch (e) {
            return { status: r.status, text: `body cut off: ${e instanceof Error ? e.name : String(e)}` };
        }
    } catch (e) {
        return { status: 0, text: `connection failed: ${e instanceof Error ? e.name : String(e)}` };
    }
}

/** Hold the audit insert: an owner transaction takes a lock no insert can pass. */
async function lockAudit(a: McpApp): Promise<pg.PoolClient> {
    const c = await a.owner.connect();
    await c.query("begin");
    await c.query("lock table mcp_audit in exclusive mode");
    return c;
}

async function unlock(c: pg.PoolClient): Promise<void> {
    await c.query("rollback");
    c.release();
}

/** Waits until an insert into mcp_audit is blocked on the lock (the row is being written, the answer held). */
async function insertBlocked(a: McpApp): Promise<void> {
    for (let i = 0; i < 200; i++) {
        const r = await a.owner.query<{ n: number }>("select count(*)::int as n from pg_locks where relation = 'mcp_audit'::regclass and not granted");
        if ((r.rows[0]?.n ?? 0) > 0) return;
        await sleep(20);
    }
    assert.fail("the audit insert never waited on the lock");
}

const undelivered = (a: McpApp, from: number) => a.base.logs.slice(from).filter((l) => l.event === "mcp_undelivered");

/** The rows as [tool, outcome, ran, delivered], and whether every row has the first row's call_id (a uuid). */
function shape(rows: Row[]) {
    const id = rows[0]?.call_id;
    return {
        rows: rows.map((r) => [r.tool, r.outcome, r.ran, r.delivered]),
        paired: typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) && rows.every((r) => r.call_id === id),
    };
}

describe("/mcp: a release that fails after the audit row is written gets a follow-up row and a log line", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
    test("the client leaves while the row is written: first row delivered, follow-up row not, a log line", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const lock = await lockAudit(a);
        const ac = new AbortController();
        const pending = post(a, t, call(1, { name: "echo_rows", arguments: { n: 3 } }), ac.signal);
        try {
            await insertBlocked(a);
            ac.abort();
            assert.equal((await pending).status, 0, "the client left");
            await sleep(150);
        } finally {
            await unlock(lock);
        }
        const rows = await rowsWhenWritten(a, 2);
        assert.deepEqual(shape(rows), {
            rows: [
                ["echo_rows", "ok", true, true],
                ["echo_rows", "error", true, false],
            ],
            paired: true,
        });
        const lines = undelivered(a, from);
        assert.equal(lines.length, 1, JSON.stringify(lines));
        assert.deepEqual([lines[0].tool, lines[0].delivered, lines[0].stage, lines[0].call_id], ["echo_rows", false, "closed", rows[0].call_id]);
    });

    test("the held answer's replay fails: the follow-up row and a log line", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const proto = StreamableHTTPServerTransport.prototype;
        const original = proto.handleRequest;
        // An answer the response refuses when it is replayed (a header value with a newline).
        proto.handleRequest = async function (this: StreamableHTTPServerTransport, _req, res) {
            res.writeHead(200, { "Content-Type": "application/json", "X-Broken": "a\nb" });
            res.end("{}");
        };
        let r: { status: number; text: string };
        try {
            r = await post(a, t, call(2, { name: "echo_rows", arguments: {} }));
        } finally {
            proto.handleRequest = original;
        }
        assert.equal(r.status, 0, r.text);
        const rows = await rowsWhenWritten(a, 2);
        assert.deepEqual(shape(rows), {
            rows: [
                ["echo_rows", "bad_input", false, true],
                ["echo_rows", "error", false, false],
            ],
            paired: true,
        });
        const lines = undelivered(a, from);
        assert.equal(lines.length, 1, JSON.stringify(lines));
        assert.deepEqual([lines[0].delivered, lines[0].stage], [false, "replay"]);
    });

    test("the fixed 500's write fails (the client left while its row was written): the follow-up row and a log line", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const proto = StreamableHTTPServerTransport.prototype;
        const original = proto.handleRequest;
        proto.handleRequest = async function () {
            throw new Error("injected serve failure before any answer");
        };
        const lock = await lockAudit(a);
        const ac = new AbortController();
        try {
            const pending = post(a, t, call(3, { name: "echo_rows", arguments: {} }), ac.signal);
            try {
                await insertBlocked(a);
                ac.abort();
                assert.equal((await pending).status, 0, "the client left");
                await sleep(150);
            } finally {
                await unlock(lock);
            }
            const rows = await rowsWhenWritten(a, 2);
            assert.deepEqual(shape(rows), {
                rows: [
                    ["echo_rows", "error", false, false],
                    ["echo_rows", "error", false, false],
                ],
                paired: true,
            });
        } finally {
            proto.handleRequest = original;
        }
        const lines = undelivered(a, from);
        assert.equal(lines.length, 1, JSON.stringify(lines));
        assert.deepEqual([lines[0].delivered, lines[0].stage], [false, "closed"]);
    });

    test("the client leaves while the per-grant 429's row is written: the 429 row, a follow-up row, a log line", async () => {
        const a = await app({ mcp: { requests_per_minute: 1 } });
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        assert.equal((await post(a, t, call(5, { name: "echo_rows", arguments: {} }))).status, 200, "the grant's one call this minute");
        const from = a.base.logs.length;
        const lock = await lockAudit(a);
        const ac = new AbortController();
        const pending = post(a, t, call(6, { name: "echo_rows", arguments: {} }), ac.signal);
        try {
            await insertBlocked(a);
            ac.abort();
            assert.equal((await pending).status, 0, "the client left");
            await sleep(150);
        } finally {
            await unlock(lock);
        }
        const rows = (await rowsWhenWritten(a, 3)).slice(1);
        assert.deepEqual(shape(rows), {
            rows: [
                ["echo_rows", "rate_limited", false, true],
                ["echo_rows", "error", false, false],
            ],
            paired: true,
        });
        const lines = undelivered(a, from);
        assert.equal(lines.length, 1, JSON.stringify(lines));
        assert.deepEqual([lines[0].tool, lines[0].delivered, lines[0].stage, lines[0].call_id], ["echo_rows", false, "closed", rows[0].call_id]);
    });

    test("normal ok: exactly one row, with a call_id; no follow-up, no log line", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(4, { name: "echo_rows", arguments: { n: 3 } }));
        assert.equal(r.status, 200, r.text);
        await sleep(200);
        assert.deepEqual(shape(await audits(a)), { rows: [["echo_rows", "ok", true, true]], paired: true });
        assert.deepEqual(undelivered(a, from), []);
    });
});
