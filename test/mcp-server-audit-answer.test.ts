/**
 * The audit row says what the tool really did and what really reached the client (R4-01, R4-02, R4-03), over live HTTP
 * against the test Postgres:
 * - a failure after the tool ran is a post-run failure: outcome error, the tool's own arguments and duration, and the
 *   mcp_admin_call line for a flagged principal (an operate tool may already have committed);
 * - a serve failure after callTool claimed the call, before anything was written: the client gets the fixed 500, so
 *   the row says error / internal, with the rows the tool produced, never the tool's ok;
 * - a client that leaves while the tool runs: the row is the tool's own entry (the exchange waits for it), never a
 *   refusal with no arguments, and it records what the client got (no answer: error / internal, with the rows the tool
 *   produced), never ok.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { McpTool, ToolResult } from "../src/mcp/types.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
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

let commits = 0;
/** An operate tool that commits, takes a moment, then resolves a malformed result (result.rows throws). */
const commitThenBreak = (): McpTool => ({
    name: "commit_then_break",
    description: "Test tool: commits, then returns no result.",
    scope: "highwater:operate",
    adminOnly: false,
    input: { n: z.number().int().min(0).max(100).optional() },
    audit: { n: "keep" },
    annotations: { readOnlyHint: false },
    async run() {
        commits++;
        await sleep(30);
        return undefined as unknown as ToolResult;
    },
});

/** The gate a gatedRows run waits on, and the signal that it started (one pair per test). */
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

async function app(): Promise<McpApp> {
    const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [commitThenBreak(), gatedRows()] });
    open.push(a);
    return a;
}

interface Row {
    tool: string;
    args: Record<string, unknown>;
    outcome: string;
    rows: number;
    ms: number;
}
const audits = async (a: McpApp) => (await a.owner.query<Row>("select tool, args, outcome, rows, ms from mcp_audit order by id")).rows;

const call = (id: number, name: string, args: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

async function post(a: McpApp, token: string, text: string, signal?: AbortSignal): Promise<{ status: number; text: string }> {
    const r = await fetch(`${a.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
        body: text,
        signal: signal ?? AbortSignal.timeout(5000),
    });
    return { status: r.status, text: await r.text() };
}

/** Poll until the audit table holds `n` rows (the row of a call whose client left is written after it left). */
async function rowsWhenWritten(a: McpApp, n: number): Promise<Row[]> {
    for (let i = 0; i < 100; i++) {
        const rows = await audits(a);
        if (rows.length >= n) return rows;
        await sleep(30);
    }
    return audits(a);
}

describe("/mcp audit row from what the tool did and what the client got", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
    test("R4-01: a failure after the tool ran is audited as a post-run error with its arguments, duration and mcp_admin_call", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] })).tokens.access_token;
        const before = commits;
        const logsBefore = a.base.logs.length;
        const r = await post(a, t, call(1, "commit_then_break", { n: 2 }));
        assert.equal(commits, before + 1, "the tool ran (and committed)");
        assert.equal(r.status, 200, r.text);
        const res = (JSON.parse(r.text) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } }).result;
        assert.equal(res?.isError, true, r.text);
        assert.equal(res?.structuredContent?.error, "internal", r.text);
        const rows = await audits(a);
        assert.equal(rows.length, 1, JSON.stringify(rows));
        assert.deepEqual(
            { tool: rows[0].tool, outcome: rows[0].outcome, rows: rows[0].rows, args: rows[0].args },
            { tool: "commit_then_break", outcome: "error", rows: 0, args: { n: 2 } },
        );
        assert.ok(rows[0].ms >= 20, `the tool's real duration, got ${rows[0].ms} ms`);
        const logs = a.base.logs.slice(logsBefore);
        assert.ok(
            logs.some((l) => l.event === "mcp_admin_call" && l.tool === "commit_then_break"),
            `mcp_admin_call logged for an operate tool that ran: ${JSON.stringify(logs.map((l) => l.event))}`,
        );
        const line = logs.find((l) => l.event === "mcp_call");
        assert.deepEqual([line?.tool, line?.outcome, line?.code, line?.args], ["commit_then_break", "error", "internal", ["n"]]);
    });

    test("R4-02: a serve failure after the tool claimed the call, before any write, is audited as the 500 the client got", async () => {
        const a = await app();
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        started = deferred();
        gate = deferred();
        const proto = StreamableHTTPServerTransport.prototype;
        const original = proto.handleRequest;
        proto.handleRequest = async function (this: StreamableHTTPServerTransport, req, res, body) {
            const sdk = original.call(this, req, res, body);
            sdk.catch(() => {});
            // The tool has claimed the call and is running; nothing is written yet. Let it finish after serve fails.
            await started.promise;
            setImmediate(gate.resolve);
            throw new Error("injected serve failure after claim");
        };
        let r: { status: number; text: string };
        try {
            r = await post(a, t, call(2, "gated_rows", { n: 3 }));
        } finally {
            proto.handleRequest = original;
        }
        assert.equal(r.status, 500, r.text);
        assert.deepEqual(JSON.parse(r.text), { error: "internal" });
        const rows = await rowsWhenWritten(a, 1);
        assert.equal(rows.length, 1, JSON.stringify(rows));
        assert.deepEqual(
            { tool: rows[0].tool, outcome: rows[0].outcome, rows: rows[0].rows, args: rows[0].args },
            { tool: "gated_rows", outcome: "error", rows: 3, args: { n: 3 } },
            "the row says what reached the client (the fixed 500), with the tool's own arguments and the rows it produced",
        );
    });

    test("R4-03: a client that leaves while the tool runs is audited with the tool's own entry (await entryArrived)", async () => {
        const a = await app();
        // A flagged (operate) principal: the tool ran, so mcp_admin_call is still written.
        const t = (await oauthOnly(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:operate"] })).tokens.access_token;
        started = deferred();
        gate = deferred();
        const logsBefore = a.base.logs.length;
        const ac = new AbortController();
        const pending = post(a, t, call(3, "gated_rows", { n: 3 }), ac.signal).catch((e: unknown) => ({ status: 0, text: String(e) }));
        await started.promise;
        ac.abort();
        assert.equal((await pending).status, 0, "the client left");
        // Give the server time to see the close (it settles the row then), then let the tool finish.
        await sleep(150);
        gate.resolve();
        const rows = await rowsWhenWritten(a, 1);
        assert.equal(rows.length, 1, JSON.stringify(rows));
        assert.deepEqual(
            { tool: rows[0].tool, outcome: rows[0].outcome, rows: rows[0].rows, args: rows[0].args },
            { tool: "gated_rows", outcome: "error", rows: 3, args: { n: 3 } },
            "the tool's own entry (not a refusal with no arguments): error (the client got nothing), with the rows the tool produced",
        );
        assert.ok(rows[0].ms >= 100, `the tool's real duration, got ${rows[0].ms} ms`);
        const logs = a.base.logs.slice(logsBefore);
        const line = logs.find((l) => l.event === "mcp_call");
        assert.deepEqual([line?.tool, line?.outcome, line?.code, line?.rows, line?.ran, line?.args], ["gated_rows", "error", "internal", 3, true, ["n"]], JSON.stringify(line));
        assert.ok(logs.some((l) => l.event === "mcp_admin_call" && l.tool === "gated_rows"), "mcp_admin_call: the tool ran");
    });
});
