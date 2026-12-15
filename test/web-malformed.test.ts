/**
 * A malformed request never stops the web server: a request target `new URL` cannot parse (`GET //`, `GET //[`)
 * is answered 400, and a handler that throws is answered 500 for that request only. Raw TCP, since fetch and
 * curl normalize the target before sending it.
 */
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { connect as tcp, type AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { connect } from "../src/db.ts";
import { startWeb } from "../src/web.ts";
import { fixtureSpendConfig } from "./helpers.ts";

/** Sends one raw request and returns the status code of the answer (null when the server closed without one). */
function raw(port: number, request: string): Promise<number | null> {
  return new Promise((resolve) => {
    const s = tcp(port, "127.0.0.1", () => s.write(request));
    s.setTimeout(5000, () => s.destroy());
    let out = "";
    s.setEncoding("latin1");
    s.on("data", (d: string) => (out += d));
    // The server may reset a refused request while it is still being sent: the answer read so far counts.
    s.on("error", () => s.destroy());
    s.on("close", () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(out);
      resolve(m ? Number(m[1]) : null);
    });
  });
}

const get = (port: number, target: string) => raw(port, `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);

describe("web: malformed requests", () => {
  const dead = connect("postgres://127.0.0.1:1/none_test");
  const logs: Record<string, unknown>[] = [];
  let server: Server;
  let port = 0;

  before(async () => {
    // A push handler that throws on /boom: stands in for any handler bug the safety net must contain.
    const boom = async (_req: unknown, _res: unknown, url: URL) => {
      if (url.pathname === "/boom") throw new Error("handler bug");
      return false;
    };
    server = startWeb({ config: fixtureSpendConfig(), db: dead, port: 0, log: (m) => logs.push(m), auth: null, pushes: [boom] });
    await new Promise((r) => server.once("listening", r));
    port = (server.address() as AddressInfo).port;
  });
  after(async () => {
    server.close();
    await dead.end();
  });

  const stillUp = async (what: string) => assert.equal(await get(port, "/livez"), 503, `the server answers /livez after ${what} (503: no database here)`);

  for (const target of ["//", "///", "//[", "http://[", "http://"]) {
    it(`GET ${target} is answered 400 and logged, and the server stays up`, async () => {
      assert.equal(await get(port, target), 400);
      assert.ok(logs.some((l) => l.event === "web_bad_request" && l.target === target), JSON.stringify(logs));
      await stillUp(target);
    });
  }

  for (const target of ["//x", "/%", "/%zz", "http://example.com/x", "*"]) {
    it(`GET ${target} gets a normal answer and the server stays up`, async () => {
      const status = await get(port, target);
      assert.ok(status != null && status < 500, `status ${status}`);
      await stillUp(target);
    });
  }

  it("an overlong request line is refused by node (431) and the server stays up", async () => {
    const status = await get(port, `/${"a".repeat(64 * 1024)}`);
    assert.ok(status === 431 || status === 400 || status === null, `status ${status}`);
    await stillUp("an overlong request line");
  });

  it("garbage that is not HTTP is refused and the server stays up", async () => {
    assert.equal(await raw(port, "\x00\x01not http at all\r\n\r\n"), 400);
    await stillUp("garbage");
  });

  it("a handler that throws is answered 500 for that request only, and logged", async () => {
    assert.equal(await get(port, "/boom"), 500);
    assert.ok(logs.some((l) => l.event === "web_request_failed" && l.path === "/boom" && l.error != null), JSON.stringify(logs));
    await stillUp("a handler error");
  });
});
