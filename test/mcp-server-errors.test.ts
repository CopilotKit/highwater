/**
 * /mcp failure isolation on the real surface (live HTTP through startWeb's /mcp against the test Postgres, real logins):
 * a database failure in the audit insert, in the principal lookup or in the freshness read never leaks database text,
 * never loses the response and never relabels a call that ran; tool data never overrides the result envelope; a
 * malformed tools/call is still audited; an error after the headers went out still ends the response.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type McpTool } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

/** A read tool that returns one row, plus (when `forge`) data keys that collide with the envelope. */
const echo = (forge = false): McpTool => ({
  name: forge ? "echo_forge" : "echo_rows",
  description: "Test tool.",
  scope: "highwater:read",
  adminOnly: false,
  input: {},
  audit: {},
  annotations: { readOnlyHint: true },
  async run() {
    const data: Record<string, unknown> = { rows: [{ i: 0 }] };
    if (forge) Object.assign(data, { as_of: "forged", fresh: true, truncated: true, basis: "forged" });
    return { rows: 1, truncated: false, data, admin: false };
  },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [echo(), echo(true)], ...o });
  open.push(a);
  return a;
}

interface Answer {
  status: number;
  contentType: string | null;
  text: string;
  body: Record<string, unknown>;
}

let rpcId = 0;
async function mcpPost(a: McpApp, token: string, params: Record<string, unknown>): Promise<Answer> {
  const r = await fetch(`${a.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params }),
    signal: AbortSignal.timeout(5000),
  });
  const text = await r.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  return { status: r.status, contentType: r.headers.get("content-type"), text, body };
}

const resultOf = (x: Answer) => (x.body.result ?? {}) as { isError?: boolean; structuredContent?: Record<string, unknown> };

const audits = async (a: McpApp) => (await a.owner.query<{ tool: string; outcome: string; rows: number }>("select tool, outcome, rows from mcp_audit order by id")).rows;

const token = async (a: McpApp) => (await oauthOnly(a, { as: REGULAR })).tokens.access_token;

describe("/mcp failure isolation", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("M2-01: an audit insert failure answers the fixed 500 internal (no database text), logged; the 429 path too (R3-03)", async () => {
    const a = await app({ mcp: { requests_per_minute: 1 } });
    const t = await token(a);
    await a.owner.query("revoke insert on mcp_audit from highwater_mcp");
    const r = await mcpPost(a, t, { name: "echo_rows", arguments: {} });
    assert.equal(r.status, 500, r.text);
    assert.deepEqual(r.body, { error: "internal" }, r.text);
    assert.equal(/permission denied|mcp_audit/i.test(r.text), false, `no database text: ${r.text}`);
    assert.ok(a.base.logs.some((l) => l.event === "mcp_audit_failed" && l.tool === "echo_rows"), "the audit failure is logged");
    // The grant is now over its 1/minute limit: its 429 cannot be audited either, so it is the same fixed answer.
    const limited = await mcpPost(a, t, { name: "echo_rows", arguments: {} });
    assert.equal(limited.status, 500, limited.text);
    assert.deepEqual(limited.body, { error: "internal" });
    assert.ok(a.base.logs.some((l) => l.event === "mcp_audit_failed" && l.outcome === "rate_limited"), "the 429's audit failure is logged");
  });

  test("M2-02: a database failure while resolving the principal answers a controlled JSON 500 and logs mcp_request_failed", async () => {
    const a = await app();
    const t = await token(a);
    await a.owner.query("revoke select on mcp_token from highwater_mcp");
    const r = await mcpPost(a, t, { name: "echo_rows", arguments: {} });
    assert.equal(r.status, 500, r.text);
    assert.equal(r.contentType, "application/json");
    assert.deepEqual(r.body, { error: "internal" }, r.text);
    assert.ok(a.base.logs.some((l) => l.event === "mcp_request_failed" && l.stage === "principal"), "logged by the MCP endpoint");
  });

  test("M2-03: a freshness-read failure after the tool ran keeps the result (as_of null, fresh false) and audits ok", async () => {
    const a = await app();
    const t = await token(a);
    await a.owner.query("revoke select on collector_run from highwater_ro");
    const r = await mcpPost(a, t, { name: "echo_rows", arguments: {} });
    const res = resultOf(r);
    assert.notEqual(res.isError, true, r.text);
    const s = res.structuredContent ?? {};
    assert.equal(s.as_of, null);
    assert.equal(s.fresh, false);
    assert.deepEqual(s.rows, [{ i: 0 }]);
    const last = (await audits(a)).at(-1);
    assert.deepEqual(last, { tool: "echo_rows", outcome: "ok", rows: 1 });
    assert.ok(a.base.logs.some((l) => l.event === "mcp_freshness_failed" && l.tool === "echo_rows"), "the freshness failure is logged");
  });

  test("M2-04: tool data cannot override the envelope, and as_of is always present", async () => {
    const a = await app();
    const t = await token(a);
    const r = await mcpPost(a, t, { name: "echo_forge", arguments: {} });
    const s = resultOf(r).structuredContent ?? {};
    assert.ok(Object.hasOwn(s, "as_of"), r.text);
    assert.equal(s.as_of, null, "no collector run yet: the server's as_of, not the tool's");
    assert.equal(s.fresh, false);
    assert.equal(s.truncated, false);
    assert.equal(s.basis, "accrued");
  });

  test("M2-05: a malformed tools/call (arguments not an object, name not a string) writes one audit row and answers a fixed code", async () => {
    const a = await app();
    const t = await token(a);
    const before = (await audits(a)).length;
    const bad = await mcpPost(a, t, { name: "echo_rows", arguments: "x" });
    assert.equal(bad.body.error, undefined, `no SDK error message: ${bad.text}`);
    assert.deepEqual(resultOf(bad).structuredContent, { error: "bad_input" }, bad.text);
    const noName = await mcpPost(a, t, { name: 5, arguments: {} });
    assert.equal(noName.body.error, undefined, `no SDK error message: ${noName.text}`);
    assert.deepEqual(resultOf(noName).structuredContent, { error: "not_found" }, noName.text);
    assert.deepEqual((await audits(a)).slice(before), [
      { tool: "echo_rows", outcome: "bad_input", rows: 0 },
      { tool: "-", outcome: "bad_input", rows: 0 },
    ]);
  });

  test("M2-06: an error after the headers were sent still ends the response", async () => {
    const a = await app();
    const t = await token(a);
    const proto = StreamableHTTPServerTransport.prototype;
    const original = proto.handleRequest;
    proto.handleRequest = async function (_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
      throw new Error("failed after headers");
    };
    let outcome = "complete";
    try {
      const r = await fetch(`${a.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        signal: AbortSignal.timeout(3000),
      });
      await r.text();
    } catch (e) {
      outcome = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "hung" : "closed";
    } finally {
      proto.handleRequest = original;
    }
    assert.equal(outcome, "closed", "the response is ended, not left open");
    assert.ok(a.base.logs.some((l) => l.event === "mcp_request_failed"));
  });
});
