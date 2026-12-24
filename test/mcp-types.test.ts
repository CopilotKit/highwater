import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Sealer } from "../src/auth/cookies.ts";
import { checkOrigin } from "../src/cloudflare.ts";
import { requestIp } from "../src/mcp/ip.ts";
import { openNonce, signNonce } from "../src/mcp/nonce.ts";
import { SCOPES, type McpTool } from "../src/mcp/types.ts";

const tool: McpTool = {
  name: "echo_service",
  description: "Echo a service id.",
  scope: "highwater:read",
  adminOnly: false,
  input: { service: z.string().max(64) },
  audit: { service: "keep" },
  annotations: { readOnlyHint: true },
  run: async (_ctx, input) => ({ rows: 1, truncated: false, data: { service: input.service }, admin: false }),
};

describe("McpTool contract", () => {
  it("registers on a real McpServer with registerTool, no cast, and tools/list advertises its input schema", async () => {
    const server = new McpServer({ name: "highwater-test", version: "0.0.0" });
    // The type-level check: McpTool.input is the SDK's own inputSchema type (npx tsc --noEmit -p . must pass, no cast).
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input, annotations: tool.annotations }, async (args) => ({
      content: [{ type: "text", text: JSON.stringify(args) }],
    }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name), ["echo_service"]);
      assert.equal(tools[0].inputSchema.type, "object");
      assert.deepEqual(Object.keys(tools[0].inputSchema.properties ?? {}), ["service"]);
      assert.deepEqual(SCOPES, ["highwater:read", "highwater:admin", "highwater:operate"]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("consent nonce", () => {
  const sealer = new Sealer("n".repeat(32));
  const fields = { person: "avery@example.com", client_id: "c1", scope: "highwater:read" };

  it("opens only with the same person and fields, before it expires", async () => {
    const n = await signNonce(sealer, fields, 600);
    assert.deepEqual(await openNonce(sealer, n, fields), { ok: true });
    assert.deepEqual(await openNonce(sealer, n, { ...fields, person: "alex@example.com" }), { ok: false, reason: "mismatch" });
    assert.deepEqual(await openNonce(sealer, n, { ...fields, scope: "highwater:admin" }), { ok: false, reason: "mismatch" });
    assert.deepEqual(await openNonce(sealer, n, { ...fields, extra: "x" }), { ok: false, reason: "mismatch" });
    assert.equal((await openNonce(sealer, undefined, fields)).ok, false);
    assert.equal((await openNonce(new Sealer("o".repeat(32)), n, fields)).ok, false, "another secret");
  });

  it("is not a session or login cookie, and neither is it", async () => {
    const session = await sealer.seal({ person: fields.person, client_id: "c1", scope: "highwater:read" }, "session", 600);
    assert.equal((await openNonce(sealer, session, fields)).ok, false);
    const n = await signNonce(sealer, fields, 600);
    assert.ok("refused" in (await sealer.open(n, "session")));
  });
});

describe("requestIp", () => {
  const req = (headers: Record<string, string>, remoteAddress = "10.0.0.9") => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;

  it("without the Cloudflare lock: Railway's X-Real-IP, never X-Forwarded-For; else the socket peer", () => {
    assert.equal(requestIp(req({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1, 203.0.113.7" }), false), "203.0.113.7");
    assert.equal(requestIp(req({ "x-forwarded-for": "198.51.100.1" }), false), "10.0.0.9");
    assert.equal(requestIp(req({ "x-real-ip": "not-an-ip" }), false), "10.0.0.9");
  });

  it("with the lock: CF-Connecting-IP only after the origin secret passed", () => {
    const lock = { mode: "enforce" as const, secret: "origin-secret" };
    const good = req({ "x-origin-auth": "origin-secret", "cf-connecting-ip": "203.0.113.8", "x-real-ip": "198.51.100.2" });
    checkOrigin(good, lock);
    assert.equal(requestIp(good, true), "203.0.113.8");
    const bad = req({ "x-origin-auth": "wrong", "cf-connecting-ip": "203.0.113.8" });
    checkOrigin(bad, lock);
    assert.equal(requestIp(bad, true), "10.0.0.9");
  });
});
