/**
 * HIGHWATER_CLOUDFLARE: the origin lock, run as the real `highwater web` process. Off (unset, empty or 0) it is exactly
 * as before; `1` answers 403 to a request without the right X-Origin-Auth (the health checks excepted); `log` serves it
 * and logs `web_origin_refused` with would_block. CF-Connecting-IP is the client address only on a request that passed.
 * Turned on without HIGHWATER_CLOUDFLARE_SECRET, the web service refuses to start. SYNTHETIC values only.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "synthetic-origin-secret-0123456789abcdef"; // gitleaks:allow (synthetic)
const KEY = "synthetic-ingest-key-0123456789abcdef"; // gitleaks:allow (synthetic)
/** Without TEST_DATABASE_URL the database is unreachable: /livez answers 503, which still shows it was served. */
const DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://127.0.0.1:1/none_test";
const LIVEZ = process.env.TEST_DATABASE_URL ? 200 : 503;
const YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  cards: { type: brex, auth: { token_env: TEST_BREX_TOKEN }, merchants: [{ match: "^anthropic", service: claude-team, items: [{ match: ".", name: Claude Team extra usage }] }] }
  claude-code: { type: claude-code, billed: { service: claude-team, item: Claude Team extra usage } }
services:
  claude-team: { name: Claude subscriptions, category: ai-api, cost_type: card, primary_connector: cards }
storage: { database_url_env: TEST_WEB_DB }
`;

type Web = { url: string; logs: Record<string, unknown>[]; child: ChildProcess };

let dir = "";
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "hw-cf-"));
  await writeFile(join(dir, "highwater.yaml"), YAML);
});

/** `highwater web` with these env vars; resolves once it logs web_listening, or with its exit code and stderr. */
function web(env: Record<string, string>): Promise<Web | { code: number | null; err: string }> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["src/cli.ts", "web"], {
    cwd: ENGINE,
    env: { PATH: process.env.PATH ?? "", HIGHWATER_CONFIG: join(dir, "highwater.yaml"), PORT: String(port), TEST_WEB_DB: DB_URL, HIGHWATER_OTLP_KEY: KEY, OTLP_DATABASE_URL: DB_URL, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: Record<string, unknown>[] = [];
  let err = "";
  child.stderr?.on("data", (b: Buffer) => (err += b.toString()));
  return new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error(`web did not start: ${err}`)), 15_000);
    child.stdout?.on("data", (b: Buffer) => {
      buf += b.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line) as Record<string, unknown>;
          logs.push(m);
          if (m.event === "web_listening") {
            clearTimeout(t);
            resolve({ url: `http://127.0.0.1:${port}`, logs, child });
          }
        } catch {
          // not a log line
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code, err });
    });
  });
}

async function started(env: Record<string, string>): Promise<Web> {
  const w = await web(env);
  if (!("url" in w)) throw new Error(`web exited ${w.code}: ${w.err}`);
  return w;
}

/** A request, then the log line `event` it caused (the child writes it just after answering). */
async function call(w: Web, path: string, headers: Record<string, string> = {}, method = "GET", event?: string): Promise<{ status: number; body: string; log?: Record<string, unknown> }> {
  const before = w.logs.length;
  const r = await fetch(`${w.url}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
  const body = await r.text();
  let log: Record<string, unknown> | undefined;
  for (let i = 0; i < 200 && event && !log; i++) {
    log = w.logs.slice(before).find((l) => l.event === event);
    if (!log) await new Promise((ok) => setTimeout(ok, 10));
  }
  return { status: r.status, body, log };
}

/** A request with its path sent exactly as given (fetch would normalize it): the status only. */
function raw(w: Web, method: string, path: string): Promise<number> {
  const u = new URL(w.url);
  return new Promise((resolve, reject) => {
    const r = request({ host: u.hostname, port: u.port, method, path, headers: { "content-type": "application/json" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    r.on("error", reject);
    r.end(method === "POST" ? "{}" : undefined);
  });
}

const OTLP = "/otlp/v1/metrics";
const json = { "content-type": "application/json" };
const ORIGIN = { "x-origin-auth": SECRET };
const SPOOF = { "cf-connecting-ip": "203.0.113.9" };

describe("HIGHWATER_CLOUDFLARE: the real web process", () => {
  const running: Web[] = [];
  after(() => {
    for (const w of running) w.child.kill();
  });
  const start = async (env: Record<string, string>) => {
    const w = await started(env);
    running.push(w);
    return w;
  };

  it("CF1: off (unset, empty, 0): as before, whatever the headers; no origin log, CF-Connecting-IP never trusted", async () => {
    for (const flag of [undefined, "", "0"]) {
      const w = await start({ ...(flag === undefined ? {} : { HIGHWATER_CLOUDFLARE: flag }), HIGHWATER_CLOUDFLARE_SECRET: SECRET });
      assert.equal((await call(w, "/")).status, 404, `${flag}: /`);
      assert.equal((await call(w, "/api/x")).status, 404, `${flag}: /api/x`);
      assert.equal((await call(w, "/livez")).status, LIVEZ, `${flag}: /livez`);
      const push = await call(w, OTLP, { ...json, ...ORIGIN, ...SPOOF }, "POST", "push_request");
      assert.equal(push.status, 401, `${flag}: the ingest key decides, as before`);
      assert.equal("ip" in (push.log ?? {}), false, `${flag}: the log is as before (no client address, CF-Connecting-IP not read)`);
      assert.equal(w.logs.find((l) => l.event === "web_listening")?.cloudflare, "off");
      assert.equal(w.logs.some((l) => l.event === "web_origin_refused"), false);
    }
  });

  it("CF2: 1 (enforce): no header or a wrong one is 403 on every path but /livez and /healthz", async () => {
    const w = await start({ HIGHWATER_CLOUDFLARE: "1", HIGHWATER_CLOUDFLARE_SECRET: SECRET });
    assert.equal(w.logs.find((l) => l.event === "web_listening")?.cloudflare, "enforce");
    for (const [path, method] of [["/", "GET"], ["/api/x", "GET"], [OTLP, "POST"]] as const) {
      const variants: Record<string, string>[] = [{}, { "x-origin-auth": "wrong" }, { "x-origin-auth": `${SECRET}x` }];
    for (const h of variants) {
        const r = await call(w, path, { ...json, ...h, "user-agent": "probe/1" }, method, "web_origin_refused");
        assert.equal(r.status, 403, `${method} ${path} ${JSON.stringify(h)}`);
        assert.match(r.body, /forbidden/);
        assert.equal(r.log?.would_block, true);
        assert.equal(r.log?.mode, "enforce");
        assert.equal(r.log?.method, method);
        assert.equal(r.log?.path, path);
        assert.equal(r.log?.user_agent, "probe/1");
        assert.equal(r.log?.reason, "x-origin-auth" in h ? "wrong_header" : "no_header");
        assert.equal(JSON.stringify(r.log).includes(SECRET), false, "the secret is never logged");
        assert.equal(JSON.stringify(r.log).includes("wrong"), r.log?.reason === "wrong_header", "nor the header sent (only the reason)");
      }
    }
    // Only the exact health paths are exempt: no spelling of them reaches past the lock.
    const near: [string, string][] = [
      ["GET", "//livez"],
      ["GET", "/livez/../api/x"],
      ["GET", "/LIVEZ"],
      ["GET", "/%6civez"],
      ["GET", "/livez/"],
      ["GET", "/livez%2f..%2fapi"],
      ["GET", "/\\livez"],
      ["HEAD", "/"],
      ["OPTIONS", OTLP],
      ["POST", `//x${OTLP}`],
    ];
    for (const [method, path] of near) assert.equal(await raw(w, method, path), 403, `${method} ${path}`);
    assert.equal(await raw(w, "GET", "/livez?x=1"), LIVEZ, "a query string is still /livez");
    // A target that is no URL is 400 before the lock looks at it, and the process lives on.
    for (const t of ["//", "//[", "http://["]) assert.equal(await raw(w, "GET", t), 400, t);
    assert.equal(await raw(w, "GET", "/livez"), LIVEZ, "still serving after the bad targets");
    assert.equal((await call(w, "/livez")).status, LIVEZ, "/livez needs no header");
    const h = await call(w, "/healthz");
    assert.notEqual(h.status, 403, "/healthz needs no header");
    assert.equal(typeof JSON.parse(h.body).ok, "boolean");
  });

  it("CF3: 1 (enforce): the right header is served as before", async () => {
    const w = await start({ HIGHWATER_CLOUDFLARE: "1", HIGHWATER_CLOUDFLARE_SECRET: SECRET });
    assert.equal((await call(w, "/", ORIGIN)).status, 404);
    assert.equal((await call(w, "/api/x", ORIGIN)).status, 404);
    assert.equal((await call(w, "/livez", ORIGIN)).status, LIVEZ);
    assert.equal((await call(w, OTLP, { ...json, ...ORIGIN }, "POST", "push_request")).status, 401, "on to the ingest key");
  });

  it("CF4: CF-Connecting-IP is the client address only after the right header; a spoofed one is ignored", async () => {
    const w = await start({ HIGHWATER_CLOUDFLARE: "1", HIGHWATER_CLOUDFLARE_SECRET: SECRET });
    const ok = await call(w, OTLP, { ...json, ...ORIGIN, ...SPOOF }, "POST", "push_request");
    assert.equal(ok.log?.ip, "203.0.113.9");
    const spoofed = await call(w, OTLP, { ...json, ...SPOOF }, "POST", "web_origin_refused");
    assert.equal(spoofed.status, 403);
    assert.equal(spoofed.log?.ip, "127.0.0.1");
    const wrong = await call(w, OTLP, { ...json, ...SPOOF, "x-origin-auth": "wrong" }, "POST", "web_origin_refused");
    assert.equal(wrong.log?.ip, "127.0.0.1");
    const junk = await call(w, OTLP, { ...json, ...ORIGIN, "cf-connecting-ip": "not-an-ip" }, "POST", "push_request");
    assert.equal(junk.log?.ip, "127.0.0.1", "a CF-Connecting-IP that is not an address is not used");
  });

  it("CF5: log (watch only): a request without the right header is served and logged with would_block", async () => {
    const w = await start({ HIGHWATER_CLOUDFLARE: "log", HIGHWATER_CLOUDFLARE_SECRET: SECRET });
    assert.equal(w.logs.find((l) => l.event === "web_listening")?.cloudflare, "log");
    const watched: Record<string, string>[] = [{}, { "x-origin-auth": "wrong" }];
    for (const h of watched) {
      const r = await call(w, "/", h, "GET", "web_origin_refused");
      assert.equal(r.status, 404, "served as before");
      assert.equal(r.log?.would_block, true);
      assert.equal(r.log?.mode, "log");
    }
    const push = await call(w, OTLP, { ...json, ...SPOOF }, "POST", "push_request");
    assert.equal(push.status, 401, "served as before: the ingest key decides");
    assert.equal(push.log?.ip, "127.0.0.1", "a request that did not pass never sets the client address");
    const passed = await call(w, OTLP, { ...json, ...ORIGIN, ...SPOOF }, "POST", "push_request");
    assert.equal(passed.log?.ip, "203.0.113.9");
    for (const t of ["//", "//["]) assert.equal(await raw(w, "GET", t), 400, `log mode: ${t}`);
    const before = w.logs.filter((l) => l.event === "web_origin_refused").length;
    await call(w, "/", ORIGIN);
    await call(w, "/livez");
    await new Promise((ok) => setTimeout(ok, 100));
    assert.equal(w.logs.filter((l) => l.event === "web_origin_refused").length, before, "a passing request and a health check log nothing");
  });

  it("CF6: turned on without a secret, or with an unknown value, web refuses to start", async () => {
    const envs: Record<string, string>[] = [{ HIGHWATER_CLOUDFLARE: "1" }, { HIGHWATER_CLOUDFLARE: "log", HIGHWATER_CLOUDFLARE_SECRET: "" }, { HIGHWATER_CLOUDFLARE: "1", HIGHWATER_CLOUDFLARE_SECRET: "   " }, { HIGHWATER_CLOUDFLARE: "true", HIGHWATER_CLOUDFLARE_SECRET: SECRET }];
    for (const env of envs) {
      const w = await web(env);
      if ("url" in w) w.child.kill();
      assert.ok(!("url" in w), `${JSON.stringify(env)}: must not listen`);
      assert.equal(w.code, 1);
      assert.match(w.err, /HIGHWATER_CLOUDFLARE/);
    }
  });
});
