/**
 * Local mode (HIGHWATER_LOCAL=1, auth/local.ts): the dashboard with no sign-in, for one person on their own machine.
 * On only for exactly "1"; refused on a non-loopback bind and wherever a production marker is set; loopback peers only.
 * The real web server over HTTP, no mocks.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createLocalAuth, isLoopbackAddress, LOCAL_EMAIL, localBindProblem, localModeOn, localPeerAllowed, PRODUCTION_MARKERS, webLogin } from "../src/auth/local.ts";
import { isAdmin, isAuthorized } from "../src/auth/policy.ts";
import { ConfigError, type SpendConfig } from "../src/config/index.ts";
import { connect } from "../src/db.ts";
import { pageV2 } from "../src/dashboard/v2/html.ts";
import { html } from "../src/dashboard/html.ts";
import { startWeb, type WebOptions } from "../src/web.ts";
import { accessLists, configWith, ENV, FIXTURE, get, WEB } from "./web-helpers.ts";
import { parseConfig } from "../src/config/index.ts";

const LOCAL = { HIGHWATER_LOCAL: "1" };

/** A raw GET with exactly these headers (fetch will not send a chosen Host): status and body. */
const raw = (url: string, headers: Record<string, string>) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const u = new URL(url);
    const r = request({ host: u.hostname, port: u.port, path: u.pathname, method: "GET", headers, setHost: false }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d: string) => (body += d)).on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    r.on("error", reject).end();
  });
const OUTSIDE = { inContainer: false };
const PUBLISHED = { ...LOCAL, HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK: "1" };
/** A container's /proc/net/route: the default route (destination 0) goes through 10.199.41.1 (little-endian hex). */
const ROUTES = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "eth0\t00000000\t0129C70A\t0003\t0\t0\t0\t00000000\t0\t0\t0",
  "eth0\t0029C70A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0",
  "",
].join("\n");
const INSIDE = { inContainer: true, routes: ROUTES };
const noWeb = (): SpendConfig => parseConfig(FIXTURE);
const google = (publicUrl = "https://spend.example.com"): SpendConfig => configWith(WEB(publicUrl, accessLists(["alex@example.com"], ["alex@example.com"])));

const refusals = (config: SpendConfig, env: Record<string, string>, o: { inContainer: boolean; routes?: string | null } = OUTSIDE): string[] => {
  try {
    webLogin(config, env, () => {}, o);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.issues.map((i) => `${i.path}: ${i.message}`);
    throw e;
  }
};

async function serve(o: Omit<WebOptions, "port" | "db" | "log">) {
  const logs: Record<string, unknown>[] = [];
  const server = startWeb({ ...o, port: 0, db: connect("postgres://127.0.0.1:1/none_test"), log: (m) => logs.push(m) });
  await new Promise((r) => server.once("listening", r));
  const a = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${a.port}`, address: a.address, logs, close: () => new Promise((r) => server.close(r)) };
}

describe("local mode: the switch", () => {
  it("L1: only HIGHWATER_LOCAL=1 turns it on; true, yes, 0, empty, ' 1' and unset do not", () => {
    assert.equal(localModeOn({ HIGHWATER_LOCAL: "1" }), true);
    for (const v of ["true", "yes", "0", "", " 1", "1 ", "TRUE", "on"]) assert.equal(localModeOn({ HIGHWATER_LOCAL: v }), false, v);
    assert.equal(localModeOn({}), false);
  });

  it("L2: HIGHWATER_LOCAL=true, =yes and =0 keep the Google login: a page request is sent to /auth/login", async () => {
    for (const v of ["true", "yes", "0"]) {
      const config = google("http://localhost:8080");
      const { auth, local } = webLogin(config, { ...ENV, HIGHWATER_LOCAL: v }, () => {}, OUTSIDE);
      assert.equal(local, null, v);
      const s = await serve({ config, auth });
      const res = await get(`${s.url}/`);
      assert.equal(res.status, 302, v);
      assert.equal(res.headers.get("location"), "/auth/login?return_to=%2F", v);
      await s.close();
    }
  });

  it("L3: without HIGHWATER_LOCAL=1 and without web.auth there is no login at all: health only, 404 elsewhere", async () => {
    const config = noWeb();
    const { auth, local } = webLogin(config, { HIGHWATER_LOCAL: "yes" }, () => {}, OUTSIDE);
    assert.equal(auth, null);
    assert.equal(local, null);
    const s = await serve({ config, auth });
    assert.equal((await get(`${s.url}/`)).status, 404);
    await s.close();
  });

  it("L4: without local mode the Google login still needs its env vars", () => {
    assert.deepEqual(refusals(google(), {}), [
      "web.auth.client_id_env: env var TEST_OIDC_CLIENT_ID is not set",
      "web.auth.client_secret_env: env var TEST_OIDC_CLIENT_SECRET is not set",
      "web.auth.session_secret_env: env var TEST_SESSION_SECRET is not set",
    ]);
  });
});

describe("local mode: refusals", () => {
  it("L5: refuses to start under NODE_ENV=production", () => {
    assert.deepEqual(refusals(noWeb(), { ...LOCAL, NODE_ENV: "production" }), ["HIGHWATER_LOCAL: local mode refused: NODE_ENV is production"]);
  });

  it("L6: refuses to start when any hosting platform marker is set", () => {
    for (const k of PRODUCTION_MARKERS) assert.deepEqual(refusals(noWeb(), { ...LOCAL, [k]: "x" }), [`HIGHWATER_LOCAL: local mode refused: ${k} is set (a hosting platform)`], k);
  });

  it("L7: refuses to start when web.public_url is not this machine", () => {
    assert.deepEqual(refusals(google(), LOCAL), ["HIGHWATER_LOCAL: local mode refused: web.public_url is not on this machine (spend.example.com)"]);
    assert.deepEqual(refusals(google("http://localhost:8080"), LOCAL), []);
  });

  it("L8: refuses the container setting outside a container; inside one it binds 0.0.0.0 and admits the default gateway only", () => {
    assert.deepEqual(refusals(noWeb(), PUBLISHED), [
      "HIGHWATER_LOCAL: local mode refused: HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1 is only for a container whose port the host publishes on 127.0.0.1",
    ]);
    assert.deepEqual(webLogin(noWeb(), PUBLISHED, () => {}, INSIDE).local, { host: "0.0.0.0", containerPublished: true, gateway: "10.199.41.1" });
    // Without the setting, a container is like any machine: 127.0.0.1, no gateway.
    assert.deepEqual(webLogin(noWeb(), LOCAL, () => {}, INSIDE).local, { host: "127.0.0.1", containerPublished: false, gateway: null });
  });

  it("L18: with the container setting and no default gateway to read, refuses to start (fails closed)", () => {
    const why = "HIGHWATER_LOCAL: local mode refused: no default gateway in /proc/net/route, so the host's published traffic cannot be told apart";
    const none = [null, "", "Iface\tDestination\tGateway\n", ROUTES.replace("0129C70A", "00000000"), "Iface\tDestination\tGateway\neth0\t00000000\tZZZZZZZZ\t0003\n", ROUTES.replace("\t0003\t", "\t0001\t")];
    for (const routes of none) assert.deepEqual(refusals(noWeb(), PUBLISHED, { inContainer: true, routes }), [why], JSON.stringify(routes));
  });

  it("L9: refuses to start on a non-loopback bind", () => {
    const config = noWeb();
    const auth = createLocalAuth();
    // The error, or null when it listened (then closed at once, so a regression fails instead of hanging).
    const refusal = (local: { host: string; containerPublished: boolean; gateway: string | null }): string | null => {
      try {
        startWeb({ config, auth, port: 0, db: connect("postgres://127.0.0.1:1/none_test"), log: () => {}, local }).close();
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    };
    assert.equal(refusal({ host: "0.0.0.0", containerPublished: false, gateway: null }), "local mode binds loopback only; refusing to listen on 0.0.0.0");
    assert.equal(refusal({ host: "192.168.1.5", containerPublished: true, gateway: "10.199.41.1" }), "local mode binds loopback only; refusing to listen on 192.168.1.5");
    assert.equal(localBindProblem("127.0.0.1", { host: "127.0.0.1", containerPublished: false, gateway: null }), null);
    assert.equal(localBindProblem("0.0.0.0", { host: "0.0.0.0", containerPublished: true, gateway: "10.199.41.1" }), null);
  });

  it("L10: logs a loud warning when it starts", () => {
    const logs: Record<string, unknown>[] = [];
    webLogin(noWeb(), LOCAL, (m) => logs.push(m), OUTSIDE);
    const w = logs.find((l) => l.event === "web_local_mode");
    assert.match(String(w?.warning), /^LOCAL MODE: NO SIGN-IN\./);
  });
});

describe("local mode: who is served", () => {
  it("L11: loopback peers only; in a loopback-published container, the default gateway too, and nothing else", () => {
    const plain = webLogin(noWeb(), LOCAL, () => {}, OUTSIDE).local!;
    const box = webLogin(noWeb(), PUBLISHED, () => {}, INSIDE).local!;
    const unpublished = webLogin(noWeb(), LOCAL, () => {}, INSIDE).local!;
    for (const m of [plain, box, unpublished]) for (const a of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"]) assert.equal(localPeerAllowed(a, m), true, a);
    // The gateway: where host-published 127.0.0.1 traffic arrives. Only with the setting.
    for (const a of ["10.199.41.1", "::ffff:10.199.41.1"]) {
      assert.equal(localPeerAllowed(a, box), true, a);
      assert.equal(localPeerAllowed(a, unpublished), false, a);
      assert.equal(localPeerAllowed(a, plain), false, a);
    }
    // A LAN host, another container, a VPC load balancer: private, but not the gateway.
    for (const a of ["10.199.41.2", "10.0.0.2", "192.168.1.20", "192.168.65.1", "172.17.0.1", "fd00::1", "fe80::1", "203.0.113.5", "::ffff:8.8.8.8", "2001:db8::1", undefined]) {
      assert.equal(localPeerAllowed(a, box), false, String(a));
    }
    assert.equal(isLoopbackAddress("128.0.0.1"), false);
  });

  it("L12: the local identity is an admin by the same check as a signed-in user, and only in local mode", async () => {
    const user = await createLocalAuth().gate(undefined as never, undefined as never, new URL("http://x/"));
    assert.deepEqual(user, { email: LOCAL_EMAIL, domain: "localhost", admin: true, local: true });
    // Without local mode the identity does not exist: no configured login lists it, and none can be admin.
    const g = google("http://localhost:8080").web.auth!;
    assert.equal(isAuthorized(LOCAL_EMAIL, g), false);
    assert.equal(isAdmin(LOCAL_EMAIL, g), false);
    for (const v of ["true", "yes", "0"]) assert.deepEqual(webLogin(noWeb(), { HIGHWATER_LOCAL: v }, () => {}, OUTSIDE), { auth: null, local: null }, v);
  });

  it("L13: binds 127.0.0.1 and serves the dashboard with no cookie to a local Host, and says so on the page", async () => {
    const config = noWeb();
    const { auth, local } = webLogin(config, LOCAL, () => {}, OUTSIDE);
    const s = await serve({ config, auth, local });
    assert.equal(s.address, "127.0.0.1");
    const port = new URL(s.url).port;
    for (const host of ["localhost", `localhost:${port}`, `127.0.0.1:${port}`, "127.0.0.1", `[::1]:${port}`, "LOCALHOST"]) {
      const res = await raw(`${s.url}/`, { Host: host });
      // No database in this test, so the page is the "unavailable" body, but inside the real frame: no login redirect.
      assert.ok(res.status !== 302 && res.status !== 403, `${host}: ${res.status}`);
      assert.match(res.body, /Local mode: no sign-in\./, host);
      assert.match(res.body, /local@localhost/);
      assert.doesNotMatch(res.body, /Sign out/);
    }
    assert.equal(s.logs.find((l) => l.event === "web_listening")?.auth, "local");
    await s.close();
  });

  it("L16: a Host that is not this machine gets 403 (DNS rebinding: a page whose name now resolves to 127.0.0.1)", async () => {
    const config = noWeb();
    const { auth, local } = webLogin(config, LOCAL, () => {}, OUTSIDE);
    const s = await serve({ config, auth, local });
    const port = new URL(s.url).port;
    for (const host of ["spend.example.com", "evil.example", `evil.example:${port}`, "localhost.evil.example", "127.0.0.1.nip.io", "127.0.0.2", "0.0.0.0", "localhost:", "localhost:abc", "[::1]evil", ""]) {
      for (const path of ["/", "/livez"]) assert.equal((await raw(`${s.url}${path}`, { Host: host })).status, 403, `${host} ${path}`);
    }
    assert.ok(s.logs.some((l) => l.event === "web_local_refused" && l.reason === "host"));
    await s.close();
  });

  it("L17: any proxy header gets 403, whatever it says: a same-host reverse proxy (nginx, Caddy, ngrok, tailscale serve) connects from 127.0.0.1", async () => {
    const config = noWeb();
    const { auth, local } = webLogin(config, LOCAL, () => {}, OUTSIDE);
    const s = await serve({ config, auth, local });
    for (const [h, v] of [["X-Forwarded-For", "127.0.0.1"], ["Forwarded", "for=127.0.0.1"], ["X-Real-IP", "127.0.0.1"], ["Via", "1.1 caddy"], ["X-Forwarded-For", ""]]) {
      for (const path of ["/", "/livez"]) assert.equal((await raw(`${s.url}${path}`, { Host: "localhost", [h]: v })).status, 403, `${h}: ${v} ${path}`);
    }
    assert.ok(s.logs.some((l) => l.event === "web_local_refused" && l.reason === "proxy_header"));
    await s.close();
  });

  it("L14: the frame draws the banner and drops Sign out only for local mode", () => {
    const f = { title: "t", nav: "overview" as const, email: "alex@example.com", admin: true, timeZone: "UTC", now: new Date(0), body: html`` };
    assert.doesNotMatch(pageV2(f), /Local mode/);
    assert.match(pageV2(f), /Sign out/);
    assert.match(pageV2({ ...f, local: true }), /Local mode: no sign-in\./);
  });

  it("L15: the server answers 403 to a peer local mode does not serve, before any route (health checks included)", async () => {
    const config = noWeb();
    const { auth, local } = webLogin(config, LOCAL, () => {}, OUTSIDE);
    const s = startWeb({ config, auth, local, port: 0, db: connect("postgres://127.0.0.1:1/none_test"), log: () => {} });
    await new Promise((r) => s.once("listening", r));
    const handler = s.listeners("request")[0] as (req: unknown, res: unknown) => Promise<void>;
    for (const path of ["/", "/livez"]) {
      let status = 0;
      const res = { headersSent: false, writeHead: (c: number) => ((status = c), res), end: () => res };
      // A forged X-Forwarded-For and Host of loopback change nothing: the socket peer decides.
      await handler({ url: path, method: "GET", headers: { "x-forwarded-for": "127.0.0.1", host: "localhost" }, socket: { remoteAddress: "203.0.113.5" } }, res);
      assert.equal(status, 403, path);
    }
    await new Promise((r) => s.close(r));
  });
});
