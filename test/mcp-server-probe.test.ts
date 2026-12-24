/**
 * Round-5 boundary probe follow-ups, over live HTTP against the test Postgres:
 * - (1) serve fails after the SDK started a held answer but before its end(): the client gets the fixed 500 and the row
 *   is error with the rows the tool produced (never ok with a reset connection);
 * - (2) a rejected transport.close() / server.close() is logged, never an unhandled rejection;
 * - (3) a post-run ToolError is a post-run error (not a refusal), logged with stage post_run; a pre-run failure that
 *   escapes callTool is a call that did not run (no mcp_admin_call).
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { type McpTool, ToolError } from "../src/mcp/types.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
    for (const a of open.splice(0)) await a.close();
});

/** A read tool that returns n rows. */
const rowsTool = (): McpTool => ({
    name: "rows_tool",
    description: "Test tool: returns n rows.",
    scope: "highwater:read",
    adminOnly: false,
    input: { n: z.number().int().min(0).max(100).optional() },
    audit: { n: "keep" },
    annotations: { readOnlyHint: true },
    async run(_ctx, input) {
        const n = typeof input.n === "number" ? input.n : 1;
        return { rows: n, truncated: false, data: { rows: Array.from({ length: n }, (_, i) => ({ i })) }, admin: false };
    },
});

/** Runs, then its result throws a ToolError when the server reads it (a post-run ToolError). */
const toolErrorAfterRun = (): McpTool => ({
    name: "tool_error_after_run",
    description: "Test tool: its result throws a ToolError when read.",
    scope: "highwater:read",
    adminOnly: false,
    input: {},
    audit: {},
    annotations: { readOnlyHint: true },
    async run() {
        const data = {};
        Object.defineProperty(data, "boom", {
            enumerable: true,
            get() {
                throw new ToolError("not_found");
            },
        });
        return { rows: 1, truncated: false, data, admin: false };
    },
});

/** Its input validation throws (a failure before the run, outside callTool's try). */
const breaksBeforeRun = (): McpTool => ({
    name: "breaks_before_run",
    description: "Test tool: validation throws.",
    scope: "highwater:read",
    adminOnly: false,
    input: {
        v: z.string().refine(() => {
            throw new Error("injected validation failure");
        }),
    },
    audit: { v: "keep" },
    annotations: { readOnlyHint: true },
    async run() {
        throw new Error("never runs");
    },
});

async function app(): Promise<McpApp> {
    const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [rowsTool(), toolErrorAfterRun(), breaksBeforeRun()] });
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

const call = (id: number, name: string, args: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

async function post(a: McpApp, token: string, text: string): Promise<{ status: number; text: string }> {
    try {
        const r = await fetch(`${a.url}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
            body: text,
            signal: AbortSignal.timeout(5000),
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

describe("/mcp round-5 probe follow-ups", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
    test("(1) serve fails after the SDK started a held answer, before its end(): the fixed 500, audited error with the rows produced", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const proto = StreamableHTTPServerTransport.prototype;
        const original = proto.handleRequest;
        proto.handleRequest = async function (this: StreamableHTTPServerTransport, req, res, body) {
            let headSeen = false;
            const wh = res.writeHead;
            res.writeHead = function (this: typeof res, ...args: unknown[]) {
                headSeen = true;
                return Reflect.apply(wh, this, args);
            } as typeof res.writeHead;
            // The SDK's end() never reaches the exchange: its held answer stays partial.
            res.end = function (this: typeof res) {
                return this;
            } as typeof res.end;
            const sdk = original.call(this, req, res, body);
            sdk.catch(() => {});
            for (let i = 0; i < 200 && !headSeen; i++) await sleep(5);
            throw new Error("injected serve failure after a partial held answer");
        };
        let r: { status: number; text: string };
        try {
            r = await post(a, t, call(1, "rows_tool", { n: 3 }));
        } finally {
            proto.handleRequest = original;
        }
        const rows = await rowsWhenWritten(a, 1);
        assert.deepEqual(
            { status: r.status, text: r.text, rows: rows.map((x) => ({ tool: x.tool, outcome: x.outcome, rows: x.rows, args: x.args })) },
            { status: 500, text: JSON.stringify({ error: "internal" }), rows: [{ tool: "rows_tool", outcome: "error", rows: 3, args: { n: 3 } }] },
        );
        const line = a.base.logs.slice(from).find((l) => l.event === "mcp_call");
        assert.deepEqual([line?.outcome, line?.code, line?.rows, line?.ran], ["error", "internal", 3, true], JSON.stringify(line));
    });

    test("(2) a rejected transport.close() and server.close() are logged, never an unhandled rejection", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        const tproto = StreamableHTTPServerTransport.prototype;
        const sproto = McpServer.prototype;
        const tclose = tproto.close;
        const sclose = sproto.close;
        tproto.close = async function () {
            throw new Error("injected transport close rejection");
        };
        sproto.close = async function () {
            throw new Error("injected server close rejection");
        };
        let r: { status: number; text: string };
        try {
            r = await post(a, t, call(2, "rows_tool", { n: 1 }));
            // The close listener runs after the answer; give the rejections time to surface.
            await sleep(300);
        } finally {
            tproto.close = tclose;
            sproto.close = sclose;
            process.off("unhandledRejection", onUnhandled);
        }
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(unhandled.map((e) => (e instanceof Error ? e.message : String(e))), [], "no unhandled rejection");
        const stages = a.base.logs
            .slice(from)
            .filter((l) => l.event === "mcp_request_failed")
            .map((l) => String(l.stage))
            .sort();
        assert.deepEqual(stages, ["close_server", "close_transport"], JSON.stringify(a.base.logs.slice(from)));
    });

    test("(3) a ToolError after the run is a post-run error, logged with stage post_run, not a refusal", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(3, "tool_error_after_run", {}));
        assert.equal(r.status, 200, r.text);
        const res = (JSON.parse(r.text) as { result?: { structuredContent?: Record<string, unknown> } }).result;
        assert.equal(res?.structuredContent?.error, "internal", r.text);
        const rows = await audits(a);
        assert.deepEqual(rows.map((x) => [x.tool, x.outcome]), [["tool_error_after_run", "error"]]);
        const failed = a.base.logs.slice(from).filter((l) => l.event === "mcp_tool_failed");
        assert.deepEqual(failed.map((l) => [l.tool, l.stage]), [["tool_error_after_run", "post_run"]], JSON.stringify(failed));
    });

    test("(3) a failure before the run, outside callTool's try, is a call that did not run: no mcp_admin_call for a flagged principal", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] })).tokens.access_token;
        const from = a.base.logs.length;
        const r = await post(a, t, call(4, "breaks_before_run", { v: "x" }));
        assert.equal(r.status, 200, r.text);
        const res = (JSON.parse(r.text) as { result?: { structuredContent?: Record<string, unknown> } }).result;
        assert.equal(res?.structuredContent?.error, "internal", r.text);
        const rows = await audits(a);
        assert.deepEqual(rows.map((x) => [x.tool, x.outcome]), [["breaks_before_run", "error"]]);
        const logs = a.base.logs.slice(from);
        const line = logs.find((l) => l.event === "mcp_call");
        assert.equal(line?.ran, false, JSON.stringify(line));
        assert.equal(
            logs.some((l) => l.event === "mcp_admin_call"),
            false,
            `no mcp_admin_call for a call that did not run: ${JSON.stringify(logs.map((l) => l.event))}`,
        );
    });
});
