/**
 * /mcp audit guards over live HTTP against the test Postgres: a task-augmented tools/call is audited and answered with
 * our fixed code (not refused by the SDK unaudited), an unknown argument key is bad_input (never stripped and run), and
 * a rate-limited audit row names only a registered tool, never the client's raw tool name.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, describe, test } from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { cap } from "../src/mcp/redact.ts";
import type { McpTool } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

let runs = 0;
const echoRows = (): McpTool => ({
  name: "echo_rows",
  description: "Test tool: returns n rows.",
  scope: "highwater:read",
  adminOnly: false,
  input: {
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    n: z.number().int().min(0).max(100).optional(),
  },
  audit: { month: "keep", n: "keep" },
  annotations: { readOnlyHint: true },
  async run(ctx, input) {
    runs++;
    const n = typeof input.n === "number" ? input.n : 1;
    const c = cap(
      Array.from({ length: n }, (_, i) => ({ i })),
      ctx.config.web.mcp.max_rows,
    );
    return { rows: c.rows.length, truncated: c.truncated, data: { rows: c.rows }, admin: false };
  },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [echoRows()], ...o });
  open.push(a);
  return a;
}

let rpcId = 0;
async function mcpPost(a: McpApp, token: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(`${a.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, ...body }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

const audits = async (a: McpApp) => (await a.owner.query<{ tool: string; args: Record<string, unknown>; outcome: string; rows: number }>("select tool, args, outcome, rows from mcp_audit order by id")).rows;

const resultOf = (b: Record<string, unknown>) => b.result as { structuredContent?: Record<string, unknown>; isError?: boolean } | undefined;

describe("/mcp audit guards", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("F1: a task-augmented tools/call is audited and answered bad_input / not_found; it spends one per-grant token", async () => {
    const a = await app({ mcp: { requests_per_minute: 3 } });
    const g = await oauthOnly(a, { as: REGULAR });
    const before = runs;
    const known = await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "echo_rows", arguments: { n: 1 }, task: { ttl: 60000 } } });
    assert.equal(known.status, 200);
    assert.equal(known.body.error, undefined, `no SDK error: ${JSON.stringify(known.body)}`);
    assert.equal(resultOf(known.body)?.isError, true);
    assert.equal(resultOf(known.body)?.structuredContent?.error, "bad_input");
    const unknown = await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "SENTINEL-task-name", arguments: {}, task: { ttl: 60000 } } });
    assert.equal(unknown.status, 200);
    assert.equal(resultOf(unknown.body)?.structuredContent?.error, "not_found");
    assert.equal(runs, before, "the tool never ran");
    const rows = await audits(a);
    assert.deepEqual(
      rows.map((r) => [r.tool, r.outcome]),
      [
        ["echo_rows", "bad_input"],
        ["-", "bad_input"],
      ],
      "one audit row per task-augmented call",
    );
    // Two tokens spent: one more call works, the next is a 429 (audited).
    const third = await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "echo_rows", arguments: {} } });
    assert.equal(resultOf(third.body)?.isError, undefined);
    assert.equal((await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "echo_rows", arguments: {} } })).status, 429);
    assert.deepEqual(
      (await audits(a)).map((r) => r.outcome),
      ["bad_input", "bad_input", "ok", "rate_limited"],
    );
  });

  test("M06: an unknown argument key is bad_input (the tool never runs unfiltered); the key is only counted", async () => {
    const a = await app();
    const g = await oauthOnly(a, { as: REGULAR });
    const before = runs;
    const r = await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "echo_rows", arguments: { mnth: "2026-01" } } });
    assert.equal(r.status, 200);
    assert.equal(resultOf(r.body)?.structuredContent?.error, "bad_input");
    assert.equal(runs, before, "the tool never ran");
    const rows = await audits(a);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, "bad_input");
    assert.deepEqual(rows[0].args, { _unknown_fields: 1 });
  });

  test("M19: a rate-limited audit row names only a registered tool, never the client's raw tool name", async () => {
    const a = await app({ mcp: { requests_per_minute: 1 } });
    const g = await oauthOnly(a, { as: REGULAR });
    assert.equal((await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "echo_rows", arguments: {} } })).status, 200);
    assert.equal((await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "SENTINEL-raw-tool-name", arguments: {} } })).status, 429);
    assert.equal((await mcpPost(a, g.tokens.access_token, { method: "tools/call", params: { name: "echo_rows", arguments: {} } })).status, 429);
    const limited = (await audits(a)).filter((r) => r.outcome === "rate_limited");
    assert.deepEqual(
      limited.map((r) => r.tool),
      ["-", "echo_rows"],
    );
  });

  /** A raw POST: the body text as given (ids JSON.stringify cannot write), the default headers overridable. */
  async function rawPost(a: McpApp, token: string, text: string, headers: Record<string, string> = {}): Promise<number> {
    try {
      const r = await fetch(`${a.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers },
        body: text,
      });
      await r.text();
      return r.status;
    } catch {
      // The connection was reset (the 413 path; see R2-01): what matters here is the audit table and the token count.
      return 0;
    }
  }

  test("R2-08: every tools/call that spends a per-grant token writes exactly one audit row, whatever refuses it; refusals before the token write none", async () => {
    // Seven SDK-side refusals below, then one valid call: eight tokens. The ninth call must be a 429.
    const a = await app({ mcp: { requests_per_minute: 8 } });
    const g = await oauthOnly(a, { as: REGULAR });
    const t = g.tokens.access_token;
    const before = runs;
    const call = (id: string) => `{"jsonrpc":"2.0",${id}"method":"tools/call","params":{"name":"echo_rows","arguments":{"n":1}}}`;

    // Refused before the per-grant limit: no token, no audit row.
    assert.equal(await rawPost(a, t, "{not json"), 400, "parse error");
    assert.equal(await rawPost(a, t, `[${call('"id":1,')}]`), 400, "batch");
    const big = await rawPost(a, t, call(`"id":1,"pad":"${"x".repeat(1024 * 1024)}",`));
    assert.ok(big === 413 || big === 0, `413 or reset, got ${big}`);
    assert.deepEqual(await audits(a), [], "nothing refused before the token is audited");

    // Each spends a token and never reaches the tool.
    const spent: [string, number][] = [
      ["no id (notification shape)", await rawPost(a, t, call(""))],
      ["id null", await rawPost(a, t, call('"id":null,'))],
      ["id 7.5", await rawPost(a, t, call('"id":7.5,'))],
      ["id 12345678901234567890", await rawPost(a, t, call('"id":12345678901234567890,'))],
      ["no text/event-stream in Accept", await rawPost(a, t, call('"id":5,'), { accept: "application/json" })],
      ["unsupported protocol version header", await rawPost(a, t, call('"id":6,'), { "mcp-protocol-version": "1999-01-01" })],
      ["unknown tool, id null", await rawPost(a, t, '{"jsonrpc":"2.0","id":null,"method":"tools/call","params":{"name":"SENTINEL-raw-name","arguments":{}}}')],
    ];
    assert.equal(runs, before, `the tool never ran: ${JSON.stringify(spent)}`);
    assert.deepEqual(
      (await audits(a)).map((r) => [r.tool, r.outcome, r.rows]),
      [...Array.from({ length: 6 }, () => ["echo_rows", "bad_input", 0]), ["-", "bad_input", 0]],
      `one audit row per token-spending tools/call: ${JSON.stringify(spent)}`,
    );

    // Exactly seven tokens were spent above (none by the three pre-token refusals): one valid call left, then 429.
    assert.equal(await rawPost(a, t, call('"id":9,')), 200);
    assert.equal(runs, before + 1);
    assert.equal(await rawPost(a, t, call('"id":10,')), 429);
    assert.deepEqual(
      (await audits(a)).slice(7).map((r) => r.outcome),
      ["ok", "rate_limited"],
    );
  });
});

/**
 * The class-1 contract (R3-02/03/04): every tools/call that spends a per-grant token, on every path, with the audit
 * insert working and with it really failing (INSERT on mcp_audit revoked from the MCP login). With the audit working:
 * the path's own answer and exactly one row. With it failing: the fixed 500 `internal`, mcp_audit_failed logged, no
 * row, and never the answer the row was meant to cover.
 */
describe("/mcp audit contract: one row or the fixed internal answer", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  const RPM = 2;
  const call = (id: string, params = '{"name":"echo_rows","arguments":{"n":1}}') => `{"jsonrpc":"2.0",${id}"method":"tools/call","params":${params}}`;

  interface Raw {
    status: number;
    text: string;
  }
  async function post(a: McpApp, token: string, text: string, headers: Record<string, string> = {}): Promise<Raw> {
    try {
      const r = await fetch(`${a.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers },
        body: text,
        signal: AbortSignal.timeout(5000),
      });
      return { status: r.status, text: await r.text() };
    } catch (e) {
      return { status: 0, text: `connection failed: ${e instanceof Error ? e.name : String(e)}` };
    }
  }
  /**
   * The same POST on a keep-alive socket, reporting whether the server closed that socket within 200 ms of a complete
   * answer: a good reply leaves it open; a late serve error that resets the connection closes it (R3-04).
   */
  function postKeepAlive(a: McpApp, token: string, text: string): Promise<Raw & { socketClosed: boolean }> {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    return new Promise((resolve) => {
      const req = http.request(
        `${a.url}/mcp`,
        { method: "POST", agent, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(text) } },
        (res) => {
          const sock = res.socket;
          let closed = false;
          sock.once("close", () => (closed = true));
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d: string) => (body += d));
          res.on("end", () =>
            setTimeout(() => {
              agent.destroy();
              resolve({ status: res.statusCode ?? 0, text: body, socketClosed: closed });
            }, 200),
          );
          res.on("error", () => {
            agent.destroy();
            resolve({ status: 0, text: `reset after ${JSON.stringify(body)}`, socketClosed: true });
          });
        },
      );
      req.on("error", (e) => {
        agent.destroy();
        resolve({ status: 0, text: `connection failed: ${e.message}`, socketClosed: true });
      });
      req.end(text);
    });
  }
  const json = (r: Raw): Record<string, unknown> => {
    try {
      return JSON.parse(r.text) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const toolAnswer = (code: string | undefined) => (r: Raw) => {
    const res = json(r).result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
    assert.ok(res, `a tools/call result: ${r.text}`);
    if (code) assert.equal(res.structuredContent?.error, code, r.text);
    else assert.notEqual(res.isError, true, r.text);
  };
  const sdkError = (r: Raw) => assert.ok(isRecord(json(r).error), `the SDK's JSON-RPC error, intact: ${r.text}`);

  type Patch = "throw-before" | "throw-after";
  interface Case {
    name: string;
    text: string;
    headers?: Record<string, string>;
    /** Valid calls made first (audit working) to use up the grant's per-minute tokens. */
    exhaust?: boolean;
    /** A serve failure injected into the SDK transport: before it answers, or after it has answered. */
    patch?: Patch;
    ok: { status: number; outcome: string; check?: (r: Raw) => void };
  }
  const cases: Case[] = [
    { name: "valid call", text: call('"id":1,'), ok: { status: 200, outcome: "ok", check: toolAnswer(undefined) } },
    { name: "malformed arguments", text: call('"id":2,', '{"name":"echo_rows","arguments":"x"}'), ok: { status: 200, outcome: "bad_input", check: toolAnswer("bad_input") } },
    { name: "task-augmented", text: call('"id":3,', '{"name":"echo_rows","arguments":{},"task":{"ttl":60000}}'), ok: { status: 200, outcome: "bad_input", check: toolAnswer("bad_input") } },
    { name: "no id (notification shape)", text: call(""), ok: { status: 202, outcome: "bad_input" } },
    { name: "id null", text: call('"id":null,'), ok: { status: 400, outcome: "bad_input", check: sdkError } },
    { name: "id 7.5", text: call('"id":7.5,'), ok: { status: 400, outcome: "bad_input", check: sdkError } },
    { name: "unsafe integer id", text: call('"id":12345678901234567890,'), ok: { status: 400, outcome: "bad_input", check: sdkError } },
    { name: "Accept without text/event-stream (406)", text: call('"id":4,'), headers: { accept: "application/json" }, ok: { status: 406, outcome: "bad_input" } },
    { name: "unsupported protocol version", text: call('"id":5,'), headers: { "mcp-protocol-version": "1999-01-01" }, ok: { status: 400, outcome: "bad_input" } },
    { name: "per-grant 429", text: call('"id":6,'), exhaust: true, ok: { status: 429, outcome: "rate_limited" } },
    { name: "serve throws before the SDK answered", text: call('"id":7,'), patch: "throw-before", ok: { status: 500, outcome: "error", check: (r) => assert.deepEqual(json(r), { error: "internal" }) } },
    { name: "serve throws after the SDK answered a refusal (id null)", text: call('"id":null,'), patch: "throw-after", ok: { status: 400, outcome: "bad_input", check: sdkError } },
    { name: "serve throws after the SDK answered a valid call", text: call('"id":8,'), patch: "throw-after", ok: { status: 200, outcome: "ok", check: toolAnswer(undefined) } },
  ];

  // One app per case (two grants each): the OAuth endpoints' own per-IP limit allows only a few grants a minute.
  const perCase = new Map<string, McpApp>();
  const caseApp = async (c: Case) => {
    let a = perCase.get(c.name);
    if (!a) perCase.set(c.name, (a = await app({ mcp: { requests_per_minute: RPM } })));
    return a;
  };

  async function withPatch<T>(patch: Patch | undefined, f: () => Promise<T>): Promise<T> {
    if (!patch) return f();
    const proto = StreamableHTTPServerTransport.prototype;
    const original = proto.handleRequest;
    proto.handleRequest =
      patch === "throw-before"
        ? async function () {
            throw new Error("injected serve failure");
          }
        : async function (this: StreamableHTTPServerTransport, req, res, body) {
            await original.call(this, req, res, body);
            throw new Error("injected serve failure after the answer");
          };
    try {
      return await f();
    } finally {
      proto.handleRequest = original;
    }
  }

  for (const c of cases) {
    for (const auditing of ["audit ok", "audit insert revoked"] as const) {
      test(`${c.name}, ${auditing}`, async () => {
        const a = await caseApp(c);
        const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
        if (c.exhaust) for (let i = 0; i < RPM; i++) assert.equal((await post(a, t, call(`"id":${100 + i},`))).status, 200);
        const rowsBefore = (await audits(a)).length;
        const failedBefore = a.base.logs.filter((l) => l.event === "mcp_audit_failed").length;
        const revoked = auditing === "audit insert revoked";
        if (revoked) await a.owner.query("revoke insert on mcp_audit from highwater_mcp");
        let r: Raw & { socketClosed?: boolean };
        try {
          r = await withPatch(c.patch, () => (c.patch === "throw-after" ? postKeepAlive(a, t, c.text) : post(a, t, c.text, c.headers)));
        } finally {
          if (revoked) await a.owner.query("grant insert on mcp_audit to highwater_mcp");
        }
        const rows = (await audits(a)).slice(rowsBefore);
        const failed = a.base.logs.filter((l) => l.event === "mcp_audit_failed").length - failedBefore;
        if (!revoked) {
          assert.equal(r.status, c.ok.status, r.text);
          c.ok.check?.(r);
          if (c.patch === "throw-after") assert.equal(r.socketClosed, false, "a complete good reply is not followed by a reset");
          assert.deepEqual(
            rows.map((x) => x.outcome),
            [c.ok.outcome],
            "exactly one audit row",
          );
          assert.equal(failed, 0);
        } else {
          assert.equal(r.status, 500, `the fixed internal answer, not the unaudited one: ${r.status} ${r.text}`);
          assert.deepEqual(json(r), { error: "internal" }, r.text);
          assert.deepEqual(rows, [], "no row (the insert was refused)");
          assert.equal(failed, 1, "one mcp_audit_failed line");
        }
      });
    }
  }
});

const isRecord = (v: unknown): v is Record<string, unknown> => v != null && typeof v === "object" && !Array.isArray(v);
