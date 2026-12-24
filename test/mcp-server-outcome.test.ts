/**
 * The audit row and the log lines say what the client actually got (round 6), over live HTTP against the test
 * Postgres:
 * - (a) when the audit insert fails, the client gets the fixed 500, so the mcp_call line says error / internal, with the
 *   rows the tool produced (never the tool's ok, never rate_limited);
 * - (b) a malformed call to a registered tool is audited with that tool's name on every path (our handler, an SDK
 *   refusal, a serve failure, the per-grant 429);
 * - (c) the parse-error 400, the 413 and the batch 400 carry Cache-Control: no-store like every other fixed answer;
 * - (d) an answer cut off by a serve failure is never audited as the tool's ok with rows, and a tool's own refusal is
 *   audited as a call that did not run (no mcp_admin_call).
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { type McpTool, ToolError } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { DEFAULT_ADMIN, oauthOnly, REGULAR } from "./mcp-helpers.ts";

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
    args: Record<string, unknown>;
    outcome: string;
    rows: number;
}
const audits = async (a: McpApp) => (await a.owner.query<Row>("select tool, args, outcome, rows from mcp_audit order by id")).rows;

async function rowsWhenWritten(a: McpApp, n: number): Promise<Row[]> {
    for (let i = 0; i < 100; i++) {
        const rows = await audits(a);
        if (rows.length >= n) return rows;
        await sleep(30);
    }
    return audits(a);
}

const call = (id: number, params: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params });

interface Raw {
    status: number;
    text: string;
    cacheControl: string | null;
}
async function post(a: McpApp, token: string, text: string, headers: Record<string, string> = {}): Promise<Raw> {
    try {
        const r = await fetch(`${a.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers },
            body: text,
            signal: AbortSignal.timeout(5000),
        });
        const cacheControl = r.headers.get("cache-control");
        try {
            return { status: r.status, text: await r.text(), cacheControl };
        } catch (e) {
            return { status: r.status, text: `body cut off: ${e instanceof Error ? e.name : String(e)}`, cacheControl };
        }
    } catch (e) {
        return { status: 0, text: `connection failed: ${e instanceof Error ? e.name : String(e)}`, cacheControl: null };
    }
}

async function withHandleRequest<T>(patch: StreamableHTTPServerTransport["handleRequest"], f: () => Promise<T>): Promise<T> {
    const proto = StreamableHTTPServerTransport.prototype;
    const original = proto.handleRequest;
    proto.handleRequest = patch;
    try {
        return await f();
    } finally {
        proto.handleRequest = original;
    }
}

const mcpCalls = (a: McpApp, from: number) => a.base.logs.slice(from).filter((l) => l.event === "mcp_call");

describe("/mcp audit and log lines from what the client got", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
    test("(a) audit insert revoked: the mcp_call line says error / internal with the rows the tool produced, as the 500 the client got (call and 429)", async () => {
        const a = await app({ mcp: { requests_per_minute: 1 } });
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        await a.owner.query("revoke insert on mcp_audit from highwater_mcp");
        try {
            const from = a.base.logs.length;
            const r = await post(a, t, call(1, { name: "echo_rows", arguments: { n: 3 } }));
            assert.equal(r.status, 500, r.text);
            assert.deepEqual(JSON.parse(r.text), { error: "internal" });
            const line = mcpCalls(a, from).at(-1);
            // The tool ran: the line keeps that and the rows it produced, though the client got the 500.
            assert.deepEqual([line?.tool, line?.outcome, line?.code, line?.rows, line?.ran, line?.args], ["echo_rows", "error", "internal", 3, true, ["n"]], JSON.stringify(line));
            // The grant is over its 1/minute limit: the 429 cannot be audited, so the client gets the 500 here too.
            const from2 = a.base.logs.length;
            const limited = await post(a, t, call(2, { name: "echo_rows", arguments: {} }));
            assert.equal(limited.status, 500, limited.text);
            const line2 = mcpCalls(a, from2).at(-1);
            assert.deepEqual([line2?.tool, line2?.outcome, line2?.code, line2?.rows, line2?.ran], ["echo_rows", "error", "internal", 0, false], JSON.stringify(line2));
        } finally {
            await a.owner.query("grant insert on mcp_audit to highwater_mcp");
        }
    });

    test("(b) a malformed call to a registered tool is audited with its name on every path", async () => {
        const malformed = { name: "echo_rows", arguments: "x" };
        const paths: { name: string; headers?: Record<string, string>; patch?: boolean; exhaust?: boolean; status: number }[] = [
            { name: "our handler", status: 200 },
            { name: "SDK refusal: Accept without text/event-stream", headers: { accept: "application/json" }, status: 406 },
            { name: "SDK refusal: unsupported protocol version", headers: { "mcp-protocol-version": "1999-01-01" }, status: 400 },
            { name: "serve failure before any answer", patch: true, status: 500 },
            { name: "per-grant 429", exhaust: true, status: 429 },
        ];
        const seen: Record<string, string[]> = {};
        let id = 10;
        for (const p of paths) {
            const a = await app({ mcp: { requests_per_minute: 1 } });
            const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
            if (p.exhaust) assert.equal((await post(a, t, call(id++, { name: "echo_rows", arguments: {} }))).status, 200);
            const before = (await audits(a)).length;
            const from = a.base.logs.length;
            const send = () => post(a, t, call(id++, malformed), p.headers);
            const r = p.patch
                ? await withHandleRequest(async function () {
                      throw new Error("injected serve failure");
                  }, send)
                : await send();
            assert.equal(r.status, p.status, `${p.name}: ${r.text}`);
            const rows = (await rowsWhenWritten(a, before + 1)).slice(before);
            seen[p.name] = [...rows.map((x) => x.tool), ...mcpCalls(a, from).map((l) => String(l.tool))];
        }
        for (const p of paths) assert.deepEqual(seen[p.name], ["echo_rows", "echo_rows"], `${p.name}: audit row tool and mcp_call tool (${JSON.stringify(seen)})`);
    });

    test("(c) the parse-error 400, the 413 and the batch 400 carry Cache-Control: no-store", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const parse = await post(a, t, "{not json");
        assert.equal(parse.status, 400, parse.text);
        const big = await post(a, t, JSON.stringify({ pad: "x".repeat(1024 * 1024 + 10) }));
        assert.equal(big.status, 413, big.text);
        const batch = await post(a, t, `[${call(1, { name: "echo_rows", arguments: {} })}]`);
        assert.equal(batch.status, 400, batch.text);
        assert.deepEqual([parse.cacheControl, big.cacheControl, batch.cacheControl], ["no-store", "no-store", "no-store"]);
    });

    test("(d) an answer cut off by a serve failure is audited as the fixed 500 the client got, not the tool's ok, and keeps that the tool ran", async () => {
        const a = await app();
        // A flagged (operate) principal: the tool ran, so mcp_admin_call is still written.
        const t = (await oauthOnly(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] })).tokens.access_token;
        const from = a.base.logs.length;
        started = deferred();
        gate = deferred();
        const original = StreamableHTTPServerTransport.prototype.handleRequest;
        const r = await withHandleRequest(async function (this: StreamableHTTPServerTransport, req, res, body) {
            const sdk = original.call(this, req, res, body);
            sdk.catch(() => {});
            // The tool claimed the call and is running: a partial answer starts, then serve fails; the tool then finishes.
            await started.promise;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.write('{"jsonrpc":"2.0"');
            setImmediate(gate.resolve);
            throw new Error("injected serve failure mid-answer");
        }, () => post(a, t, call(20, { name: "gated_rows", arguments: { n: 3 } })));
        const rows = await rowsWhenWritten(a, 1);
        assert.equal(rows.length, 1, JSON.stringify(rows));
        assert.deepEqual(
            { status: r.status, text: r.text, row: { tool: rows[0].tool, outcome: rows[0].outcome, rows: rows[0].rows, args: rows[0].args } },
            { status: 500, text: JSON.stringify({ error: "internal" }), row: { tool: "gated_rows", outcome: "error", rows: 3, args: { n: 3 } } },
            "error (the client got the 500), with the rows the tool produced",
        );
        const line = mcpCalls(a, from).at(-1);
        assert.deepEqual([line?.tool, line?.outcome, line?.code, line?.rows, line?.ran, line?.args], ["gated_rows", "error", "internal", 3, true, ["n"]], JSON.stringify(line));
        assert.ok(a.base.logs.slice(from).some((l) => l.event === "mcp_admin_call" && l.tool === "gated_rows"), "mcp_admin_call: the tool ran");
    });

    test("(d) a tool's own refusal is audited as a call that did not run: no mcp_admin_call for a flagged principal", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(30, { name: "refuses", arguments: {} }));
        assert.equal(r.status, 200, r.text);
        const res = (JSON.parse(r.text) as { result?: { structuredContent?: Record<string, unknown> } }).result;
        assert.equal(res?.structuredContent?.error, "not_found", r.text);
        const rows = await audits(a);
        assert.deepEqual(rows.map((x) => [x.tool, x.outcome]), [["refuses", "bad_input"]]);
        const events = a.base.logs.slice(from).map((l) => l.event);
        assert.ok(events.includes("mcp_call"), JSON.stringify(events));
        assert.equal(events.includes("mcp_admin_call"), false, `no mcp_admin_call for a refused call: ${JSON.stringify(events)}`);
    });
});
