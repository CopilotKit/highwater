/**
 * /mcp request limits on the real surface (live HTTP through startWeb's /mcp against the test Postgres, real logins):
 * the body is decoded as UTF-8 once, so a character split across two writes arrives intact, and its size cap counts
 * bytes; a JSON-RPC batch (an array body) is refused, so one per-grant token never covers N tool calls; GET and DELETE
 * answer 405 (the endpoint is stateless, so a GET stream could never carry a message).
 */
import assert from "node:assert/strict";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { after, describe, test } from "node:test";
import { z } from "zod";
import { type McpTool } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

/** A read tool that answers its q argument back, so the decoded value is visible. */
const echoQ = (): McpTool => ({
  name: "echo_q",
  description: "Test tool.",
  scope: "highwater:read",
  adminOnly: false,
  input: { q: z.string().max(200).optional() },
  audit: { q: "text" },
  annotations: { readOnlyHint: true },
  async run(_ctx, input) {
    return { rows: 0, truncated: false, data: { q: input.q ?? null }, admin: false };
  },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [echoQ()], ...o });
  open.push(a);
  return a;
}

const token = async (a: McpApp) => (await oauthOnly(a, { as: REGULAR })).tokens.access_token;

const headersFor = (t: string) => ({ "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t}` });

/**
 * POST `parts` to /mcp as separate chunked writes, `pauseMs` between them (0: back to back). Settles once the response
 * has ended and the upload has finished or failed: `upload` is "sent" when every byte was written and the request
 * ended, else the socket error's code (the server dropped the connection mid-body).
 */
function postInParts(a: McpApp, t: string, parts: Buffer[], pauseMs = 50): Promise<{ status: number; text: string; upload: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(`${a.url}/mcp`);
    let response: { status: number; text: string } | null = null;
    let upload: string | null = null;
    // A reset can follow the last write handed to the kernel, so settle 200 ms after both ends, an error overriding "sent".
    const settle = () => {
      if (response && upload) setTimeout(() => response && resolve({ ...response, upload: upload ?? "" }), 200);
    };
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { ...headersFor(t), "transfer-encoding": "chunked" } }, (res) => {
      const got: Buffer[] = [];
      res.on("data", (c: Buffer) => got.push(c));
      res.on("end", () => {
        response = { status: res.statusCode ?? 0, text: Buffer.concat(got).toString("utf8") };
        settle();
      });
      res.on("error", () => undefined);
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      const first = upload === null;
      upload = e.code ?? e.message;
      if (response) {
        if (first) settle();
      } else reject(e);
    });
    req.on("finish", () => {
      upload ??= "sent";
      settle();
    });
    req.setTimeout(5000, () => req.destroy(new Error("timed out")));
    req.flushHeaders();
    const write = async () => {
      for (const p of parts) {
        if (req.destroyed) return;
        await new Promise<void>((r) => req.write(p, () => r()));
        if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      }
      req.end();
    };
    write().catch(reject);
  });
}

/** A promise and the function that resolves it. */
function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => undefined as void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const audits = async (a: McpApp) => (await a.owner.query<{ tool: string; outcome: string }>("select tool, outcome from mcp_audit order by id")).rows;

describe("/mcp request limits", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("M2-07: a multibyte character split across two writes reaches the tool intact", async () => {
    const a = await app();
    const t = await token(a);
    const q = "prix €42 — ok";
    const raw = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo_q", arguments: { q } } }), "utf8");
    // Split inside the euro sign (3 bytes: e2 82 ac), after its first byte.
    const at = raw.indexOf(Buffer.from("€", "utf8")) + 1;
    const r = await postInParts(a, t, [raw.subarray(0, at), raw.subarray(at)]);
    assert.equal(r.status, 200, r.text);
    const body = JSON.parse(r.text) as { result?: { structuredContent?: Record<string, unknown> } };
    assert.equal(body.result?.structuredContent?.q, q, r.text);
  });

  test("M2-07: the body cap counts bytes, not characters (a body under 1 MiB characters but over 1 MiB bytes is 413)", async () => {
    const a = await app();
    const t = await token(a);
    // 400,000 euro signs: 400,000 UTF-16 units but 1,200,000 bytes.
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo_q", arguments: { q: "€".repeat(400_000) } } });
    const r = await fetch(`${a.url}/mcp`, { method: "POST", headers: headersFor(t), body, signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    assert.equal(r.status, 413, text);
  });

  test("R2-01: a body over the cap sent in several chunks gets the 413, not a reset socket", async () => {
    const a = await app();
    const t = await token(a);
    // 64 writes of 64 KiB, back to back: 4 MiB, past the 1 MiB cap partway through, so body bytes are still in flight
    // when the server stops reading.
    const parts = Array.from({ length: 64 }, () => Buffer.alloc(64 * 1024, "a"));
    let outcome: { status: number; upload: string } | string;
    try {
      const r = await postInParts(a, t, parts, 0);
      outcome = { status: r.status, upload: r.upload };
    } catch (e) {
      outcome = `request failed: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
    }
    assert.deepEqual(outcome, { status: 413, upload: "sent" }, "the 413 arrives and the connection is not dropped mid-body");
  });

  test("R2-drain: a far over-cap body is cut off after the drain allowance, not read to its end", async () => {
    const a = await app();
    const t = await token(a);
    // 256 writes of 256 KiB, back to back: 64 MiB, far past the 1 MiB cap plus the drain allowance. The server answers
    // 413, reads a bounded amount more, then closes the connection, so the upload fails before its last byte.
    const parts = Array.from({ length: 256 }, () => Buffer.alloc(256 * 1024, "a"));
    const started = Date.now();
    let outcome: { status: number; upload: string } | string;
    try {
      const r = await postInParts(a, t, parts, 0);
      outcome = { status: r.status, upload: r.upload };
    } catch (e) {
      outcome = `request failed: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
    }
    const took = Date.now() - started;
    assert.ok(typeof outcome === "object", `the 413 arrives first: ${String(outcome)}`);
    assert.equal(outcome.status, 413);
    assert.notEqual(outcome.upload, "sent", "the server stopped reading and closed the connection before the 64 MiB ended");
    assert.ok(took < 4000, `closed within the bound (${took} ms)`);
  });

  test("R3-01: a client that sends part of a body and leaves before the read starts gets its read settled, and the server stays up", async () => {
    const a = await app();
    const t = await token(a);
    // Hold the token lookup (resolvePrincipal reads mcp_token) so the client is gone before /mcp reads the body.
    const lock = await a.owner.connect();
    await lock.query("begin");
    await lock.query("lock table mcp_token in access exclusive mode");
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await lock.query("rollback");
      lock.release();
    };
    try {
      // See the handler's own request and response: `answered` is set when the /mcp handler calls res.end, which it
      // does only after readUtf8Body settles.
      const arrival = signal();
      const closing = signal();
      let answered = false;
      const onRequest = (req: IncomingMessage, res: ServerResponse) => {
        if (req.url !== "/mcp") return;
        const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
        (res as unknown as { end: (...args: unknown[]) => ServerResponse }).end = (...args: unknown[]) => {
          answered = true;
          return end(...args);
        };
        req.once("close", () => closing.resolve());
        arrival.resolve();
      };
      a.server.on("request", onRequest);
      const u = new URL(a.url);
      const sock = connect({ host: u.hostname, port: Number(u.port) });
      await new Promise<void>((r, j) => sock.once("connect", r).once("error", j));
      sock.on("error", () => undefined);
      const head = [`POST /mcp HTTP/1.1`, `Host: ${u.host}`, `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `Authorization: Bearer ${t}`, `Content-Length: 1000`, "", ""].join("\r\n");
      sock.write(head + '{"jsonrpc":"2.0","id":1,');
      await arrival.promise;
      sock.destroy();
      await closing.promise;
      // The request is destroyed (its close has fired) before the body read begins: now let the lookup through.
      await release();
      const deadline = Date.now() + 2000;
      while (!answered && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      a.server.off("request", onRequest);
      assert.ok(answered, "the /mcp handler settled its body read and finished within 2 s, not left pending");
      // The server still answers a normal call.
      const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo_q", arguments: { q: "ok" } } });
      const r = await fetch(`${a.url}/mcp`, { method: "POST", headers: headersFor(t), body, signal: AbortSignal.timeout(5000) });
      const text = await r.text();
      assert.equal(r.status, 200, text);
    } finally {
      await release();
    }
  });

  test("M2-08: a JSON-RPC batch is refused with 400 and runs no tool, so it cannot spend one token on N calls", async () => {
    const a = await app({ mcp: { requests_per_minute: 2 } });
    const t = await token(a);
    const batch = [1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo_q", arguments: { q: "x" } } }));
    const r = await fetch(`${a.url}/mcp`, { method: "POST", headers: headersFor(t), body: JSON.stringify(batch), signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    assert.equal(r.status, 400, text);
    assert.deepEqual(await audits(a), [], "no tool ran");
  });

  test("M2-09: GET and DELETE /mcp answer 405 with Allow: POST, not a held stream", async () => {
    const a = await app();
    const t = await token(a);
    for (const method of ["GET", "DELETE"]) {
      let status = 0;
      let allow: string | null = null;
      let outcome = "answered";
      try {
        const r = await fetch(`${a.url}/mcp`, { method, headers: headersFor(t), signal: AbortSignal.timeout(2000) });
        status = r.status;
        allow = r.headers.get("allow");
        await r.text();
      } catch (e) {
        outcome = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "held open" : String(e);
      }
      assert.equal(outcome, "answered", `${method}: ${outcome} (status ${status})`);
      assert.equal(status, 405, method);
      assert.equal(allow, "POST", method);
    }
  });
});
