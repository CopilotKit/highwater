/**
 * mcp_audit records whether the tool ran and whether its answer reached the client (ran, delivered), over live HTTP
 * against the test Postgres, and the mcp_call line carries the same two values:
 * - a normal ok call: ran, delivered;
 * - the tool ran, then the client left: ran, not delivered;
 * - an answer cut off by a serve failure: ran, not delivered;
 * - the audit insert fails: no row; the line says ran, not delivered (the client got the fixed 500);
 * - a pre-run refusal (bad_input), a tool's own ToolError refusal and the per-grant 429: not ran, delivered.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { type McpTool, ToolError } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
    for (const a of open.splice(0)) await a.close();
});

interface Deferred {
    promise: Promise<void>;
    resolve: () => void;
}
const deferred = (): Deferred => {
    let resolve = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
};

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

/** A read tool whose run refuses with its own fixed code. */
const refuses = (): McpTool => ({
    name: "refuses",
    description: "Test tool: refuses with not_found.",
    scope: "highwater:read",
    adminOnly: false,
    input: {},
    audit: {},
    annotations: { readOnlyHint: true },
    async run() {
        throw new ToolError("not_found");
    },
});

let started = deferred();
let gate = deferred();
const gatedRows = (): McpTool => ({
    name: "gated_rows",
    description: "Test tool: waits for the test's gate, then returns n rows.",
    scope: "highwater:read",
    adminOnly: false,
    input: { n: z.number().int().min(0).max(100).optional() },
    audit: { n: "keep" },
    annotations: { readOnlyHint: true },
    async run(_ctx, input) {
        started.resolve();
        await gate.promise;
        const n = typeof input.n === "number" ? input.n : 1;
        return { rows: n, truncated: false, data: { rows: Array.from({ length: n }, (_, i) => ({ i })) }, admin: false };
    },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
    const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [echoRows(), refuses(), gatedRows()], ...o });
    open.push(a);
    return a;
}

interface Row {
    tool: string;
    outcome: string;
    ran: boolean;
    delivered: boolean;
}
const audits = async (a: McpApp) => (await a.owner.query<Row>("select tool, outcome, ran, delivered from mcp_audit order by id")).rows;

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

const mcpCalls = (a: McpApp, from: number) => a.base.logs.slice(from).filter((l) => l.event === "mcp_call");

/** The last row as [tool, outcome, ran, delivered] and the last mcp_call line's [ran, delivered]. */
async function seen(a: McpApp, from: number, n = 1) {
    const rows = await rowsWhenWritten(a, n);
    const r = rows.at(-1);
    const line = mcpCalls(a, from).at(-1);
    return { row: r ? [r.tool, r.outcome, r.ran, r.delivered] : null, line: [line?.ran, line?.delivered] };
}

describe("/mcp audit row and mcp_call line record ran and delivered", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
    test("normal ok: ran true, delivered true", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(1, { name: "echo_rows", arguments: { n: 3 } }));
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(await seen(a, from), { row: ["echo_rows", "ok", true, true], line: [true, true] });
    });

    test("tool ran, then the client left: ran true, delivered false", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        started = deferred();
        gate = deferred();
        const from = a.base.logs.length;
        const ac = new AbortController();
        const pending = post(a, t, call(2, { name: "gated_rows", arguments: { n: 3 } }), ac.signal);
        await started.promise;
        ac.abort();
        assert.equal((await pending).status, 0, "the client left");
        await sleep(150);
        gate.resolve();
        assert.deepEqual(await seen(a, from), { row: ["gated_rows", "error", true, false], line: [true, false] });
    });

    test("cut-off answer: ran true, delivered false", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        started = deferred();
        gate = deferred();
        const from = a.base.logs.length;
        const proto = StreamableHTTPServerTransport.prototype;
        const original = proto.handleRequest;
        proto.handleRequest = async function (this: StreamableHTTPServerTransport, req, res, body) {
            const sdk = original.call(this, req, res, body);
            sdk.catch(() => {});
            await started.promise;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.write('{"jsonrpc":"2.0"');
            setImmediate(gate.resolve);
            throw new Error("injected serve failure mid-answer");
        };
        let r: { status: number; text: string };
        try {
            r = await post(a, t, call(3, { name: "gated_rows", arguments: { n: 3 } }));
        } finally {
            proto.handleRequest = original;
        }
        assert.equal(r.status, 500, r.text);
        assert.deepEqual(await seen(a, from), { row: ["gated_rows", "error", true, false], line: [true, false] });
    });

    test("audit-write failure: no row; the line says ran true, delivered false", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        await a.owner.query("revoke insert on mcp_audit from highwater_mcp");
        try {
            const from = a.base.logs.length;
            const r = await post(a, t, call(4, { name: "echo_rows", arguments: { n: 3 } }));
            assert.equal(r.status, 500, r.text);
            assert.equal((await audits(a)).length, 0, "no row");
            const line = mcpCalls(a, from).at(-1);
            assert.deepEqual([line?.outcome, line?.ran, line?.delivered], ["error", true, false], JSON.stringify(line));
        } finally {
            await a.owner.query("grant insert on mcp_audit to highwater_mcp");
        }
    });

    test("pre-run refusal (bad_input): ran false, delivered true", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(5, { name: "echo_rows", arguments: { n: "x" } }));
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(await seen(a, from), { row: ["echo_rows", "bad_input", false, true], line: [false, true] });
    });

    test("ToolError refusal: ran false, delivered true", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(6, { name: "refuses", arguments: {} }));
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(await seen(a, from), { row: ["refuses", "bad_input", false, true], line: [false, true] });
    });

    test("per-grant 429: ran false, delivered true", async () => {
        const a = await app({ mcp: { requests_per_minute: 1 } });
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        assert.equal((await post(a, t, call(7, { name: "echo_rows", arguments: {} }))).status, 200);
        const from = a.base.logs.length;
        const r = await post(a, t, call(8, { name: "echo_rows", arguments: {} }));
        assert.equal(r.status, 429, r.text);
        assert.deepEqual(await seen(a, from, 2), { row: ["echo_rows", "rate_limited", false, true], line: [false, true] });
    });
});
