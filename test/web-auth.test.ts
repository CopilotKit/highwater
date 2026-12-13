/**
 * The web login gate, end to end over real HTTP: a local fake OpenID Connect issuer (discovery, JWKS,
 * token endpoint; ID tokens signed with a test RSA key) and the real web server. No mocks of the flow.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { checkWebEnv, ConfigError, parseConfig } from "../src/config/index.ts";
import { connect } from "../src/db.ts";
import { startWeb } from "../src/web.ts";
import { app, CLIENT_SECRET, configWith, cookieHeader, cookiesOf, ENV, fakeIssuer, FIXTURE, get, login, SESSION, SESSION_SECRET, WEB } from "./web-helpers.ts";

const issuesOf = (web: string): string[] => {
  try {
    configWith(web);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.issues.map((i) => `${i.path}: ${i.message}`);
    throw e;
  }
};

const denied = (logs: Record<string, unknown>[]) => logs.filter((l) => l.event === "auth_denied");

describe("web login gate (fake OpenID Connect issuer over HTTP)", () => {
  let issuer: Awaited<ReturnType<typeof fakeIssuer>>;
  let a: Awaited<ReturnType<typeof app>>;
  before(async () => {
    issuer = await fakeIssuer();
    a = await app(issuer);
  });
  after(async () => {
    await a.close();
    issuer.server.close();
  });
  const reset = () => {
    issuer.state.claims = (c) => c;
    a.logs.length = 0;
  };

  it("W1: an unauthenticated page request is sent to /auth/login (with where it was going)", async () => {
    reset();
    const res = await get(`${a.url}/`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/auth/login?return_to=%2F");
  });

  it("W1b: a non-GET request without a session gets 401, not a redirect", async () => {
    const res = await fetch(`${a.url}/`, { method: "POST", redirect: "manual" });
    assert.equal(res.status, 401);
  });

  it("W2: login sends PKCE (S256), state and nonce; an allowed domain gets a session and then the page", async () => {
    reset();
    const { res, start } = await login(a);
    const loc = new URL(start.headers.get("location") ?? "");
    assert.equal(loc.origin, issuer.base);
    for (const p of ["state", "nonce", "code_challenge", "redirect_uri", "scope"]) assert.ok(loc.searchParams.get(p), p);
    assert.equal(loc.searchParams.get("redirect_uri"), `${new URL(a.url).protocol}//localhost:${new URL(a.url).port}/auth/callback`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/reports");
    const set = cookiesOf(res);
    const session = set[SESSION];
    assert.ok(session, JSON.stringify(set));
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age="]) assert.ok(session.includes(attr), `${attr} in ${session}`);
    assert.ok(!/Domain=/i.test(session), "host-only cookie");
    // Past the gate: the dashboard page itself runs (and answers 503: this suite has no database).
    const page = await get(`${a.url}/`, cookieHeader({ [SESSION]: session }));
    assert.equal(page.status, 503);
    assert.match(await page.text(), /Data unavailable/);
    const ok = a.logs.find((l) => l.event === "auth_login_ok");
    assert.equal(ok?.email, "alex@example.com");
    assert.equal(ok?.hd, "example.com");
    const all = JSON.stringify(a.logs);
    for (const secret of [issuer.state.lastIdToken, CLIENT_SECRET, SESSION_SECRET, session.split(";")[0].split("=")[1], "placeholder-access-token"]) assert.ok(!all.includes(secret), "no token or secret in the logs");
  });

  it("W3: a verified user from a domain not in allowed_domains gets 403", async () => {
    reset();
    issuer.state.claims = (c) => ({ ...c, email: "eve@other.example.net", hd: "other.example.net" });
    const { res } = await login(a);
    assert.equal(res.status, 403);
    assert.ok(!cookiesOf(res)[SESSION]?.includes("Max-Age=4"), "no session");
    assert.equal(denied(a.logs)[0]?.reason, "wrong_domain");
    assert.equal(denied(a.logs)[0]?.email, "eve@other.example.net");
  });

  it("W3b: no hd claim (a personal account) gets 403 even when the email ends in an allowed domain", async () => {
    reset();
    issuer.state.claims = (c) => {
      const { hd: _hd, ...rest } = c;
      return { ...rest, email: "mallory@example.com" };
    };
    const { res } = await login(a);
    assert.equal(res.status, 403);
    assert.equal(denied(a.logs)[0]?.reason, "wrong_domain");
  });

  it("W4: email_verified false gets 403", async () => {
    reset();
    issuer.state.claims = (c) => ({ ...c, email_verified: false });
    const { res } = await login(a);
    assert.equal(res.status, 403);
    assert.equal(denied(a.logs)[0]?.reason, "unverified_email");
  });

  it("W5: a state that does not match the login cookie gets 400, and the code is never exchanged", async () => {
    reset();
    const before = issuer.state.tokenCalls;
    const { res } = await login(a, (cb) => cb.searchParams.set("state", "forged"));
    assert.equal(res.status, 400);
    assert.equal(denied(a.logs)[0]?.reason, "bad_state");
    assert.equal(issuer.state.tokenCalls, before);
  });

  it("W5b: a callback without the login cookie gets 400", async () => {
    reset();
    const { res } = await login(a, () => {}, { dropLoginCookie: true });
    assert.equal(res.status, 400);
    assert.equal(denied(a.logs)[0]?.reason, "bad_state");
  });

  it("W6: an ID token with another nonce gets 400", async () => {
    reset();
    issuer.state.claims = (c) => ({ ...c, nonce: "replayed" });
    const { res } = await login(a);
    assert.equal(res.status, 400);
    assert.equal(denied(a.logs)[0]?.reason, "bad_nonce");
  });

  it("W7: an expired ID token is rejected", async () => {
    reset();
    const past = Math.floor(Date.now() / 1000) - 7200;
    issuer.state.claims = (c) => ({ ...c, iat: past, exp: past + 600 });
    const { res } = await login(a);
    assert.equal(res.status, 401);
    assert.equal(denied(a.logs)[0]?.reason, "invalid_id_token");
    assert.match(String(denied(a.logs)[0]?.detail), /exp/);
  });

  it("W7b: an ID token for another client (aud) or issuer is rejected", async () => {
    reset();
    issuer.state.claims = (c) => ({ ...c, aud: "someone-else" });
    assert.equal((await login(a)).res.status, 401);
    issuer.state.claims = (c) => ({ ...c, iss: "https://evil.example.com" });
    assert.equal((await login(a)).res.status, 401);
    assert.deepEqual(denied(a.logs).map((l) => l.reason), ["invalid_id_token", "invalid_id_token"]);
  });

  it("W8: a tampered session cookie is not a session; logout ends the session", async () => {
    reset();
    const { res } = await login(a);
    const session = cookiesOf(res)[SESSION].split(";")[0];
    const forged = session.slice(0, -3) + (session.endsWith("AAA") ? "BBB" : "AAA");
    assert.equal((await get(`${a.url}/`, forged)).status, 302);
    const out = await get(`${a.url}/auth/logout`, session);
    assert.equal(out.status, 200);
    assert.match(cookiesOf(out)[SESSION], /Max-Age=0/);
    assert.ok(a.logs.some((l) => l.event === "auth_logout" && l.email === "alex@example.com"));
  });

  it("W9: /livez and /healthz stay open without a session; unknown routes need one", async () => {
    reset();
    assert.notEqual((await get(`${a.url}/livez`)).status, 302);
    assert.notEqual((await get(`${a.url}/healthz`)).status, 302);
    assert.equal((await get(`${a.url}/anything/else`)).status, 302);
  });

  it("W10: return_to only goes to a local path", async () => {
    reset();
    const start = await get(`${a.url}/auth/login?return_to=${encodeURIComponent("//evil.example.com/x")}`);
    const atIssuer = await get(start.headers.get("location") ?? "");
    const cb = new URL(atIssuer.headers.get("location") ?? "");
    cb.hostname = "127.0.0.1";
    const res = await get(cb.toString(), cookieHeader(cookiesOf(start)));
    assert.equal(res.headers.get("location"), "/");
  });
});

describe("web without a login configured", () => {
  it("W11: binds 127.0.0.1 only, says why, and serves nothing but /livez and /healthz", async () => {
    const logs: Record<string, unknown>[] = [];
    const db = connect("postgres://127.0.0.1:1/none_test");
    const server = startWeb({ config: parseConfig(FIXTURE), db, port: 0, log: (m) => logs.push(m), auth: null });
    try {
      await new Promise((r) => server.once("listening", r));
      const addr = server.address() as AddressInfo;
      assert.equal(addr.address, "127.0.0.1");
      const base = `http://127.0.0.1:${addr.port}`;
      for (const p of ["/", "/auth/login", "/auth/callback", "/reports"]) assert.equal((await get(`${base}${p}`)).status, 404, p);
      assert.equal((await get(`${base}/livez`)).status, 503); // served (the database is down here)
      const why = logs.find((l) => l.event === "web_auth_disabled");
      assert.equal(why?.host, "127.0.0.1");
      assert.match(String(why?.reason), /web\.auth/);
    } finally {
      server.close();
      await db.end();
    }
  });

  it("W12: a config with web.auth refuses to start without the auth gate", () => {
    const config = configWith(WEB("https://dash.example.com"));
    const db = connect("postgres://127.0.0.1:1/none_test");
    try {
      assert.throws(() => startWeb({ config, db, port: 0, log: () => {}, auth: null }), /web\.auth/);
    } finally {
      void db.end();
    }
  });
});

describe("web.auth config", () => {
  it("C1: a full block parses with defaults", () => {
    const c = configWith(WEB("https://dash.example.com/"));
    assert.equal(c.web.public_url, "https://dash.example.com");
    assert.equal(c.web.auth?.provider, "google");
    assert.deepEqual(c.web.auth?.allowed_domains, ["example.com", "example.org"]);
    assert.equal(c.web.auth?.cookie.name, "__Host-highwater_session");
    assert.equal(c.web.auth?.cookie.secure, true);
    assert.equal(c.web.auth?.session_hours, 12);
  });

  it("C2: no web block means no auth", () => {
    assert.equal(parseConfig(FIXTURE).web.auth, null);
  });

  it("C3: strict checks", () => {
    const base = (domains: string, extra = "", url = "https://dash.example.com", provider = "google") =>
      `web:\n  public_url: ${url}\n  auth:\n    provider: ${provider}\n    allowed_domains: ${domains}\n${extra}`;
    assert.ok(issuesOf(base("[]")).includes("web.auth.allowed_domains: needs at least one domain"));
    assert.ok(issuesOf(`web:\n  public_url: https://dash.example.com\n  auth:\n    provider: google\n`).includes("web.auth.allowed_domains: needs at least one domain"));
    assert.ok(issuesOf(base("[Example.com]")).some((i) => i.startsWith("web.auth.allowed_domains[0]:")));
    assert.ok(issuesOf(base("['@example.com']")).some((i) => i.startsWith("web.auth.allowed_domains[0]:")));
    assert.ok(issuesOf(base("['*.example.com']")).some((i) => i.startsWith("web.auth.allowed_domains[0]:")));
    assert.ok(issuesOf(base("[example.com]", "", "https://dash.example.com", "github")).some((i) => i.startsWith("web.auth.provider:")));
    assert.ok(issuesOf(base("[example.com]", "    allowed_emails: [a@example.com]\n")).some((i) => i.startsWith("web.auth.allowed_emails: unknown key")));
    assert.ok(issuesOf(base("[example.com]", "", "http://dash.example.com")).some((i) => i.startsWith("web.public_url:")));
    assert.ok(issuesOf(`web:\n  auth:\n    allowed_domains: [example.com]\n`).includes("web.public_url: is required when web.auth is set"));
    assert.ok(issuesOf(base("[example.com]", "    cookie: { secure: false }\n")).some((i) => i.startsWith("web.auth.cookie")));
    assert.deepEqual(issuesOf(base("[example.com]", "", "http://localhost:8080")), []);
  });

  it("C4: the web command's env check names every missing variable, and a short session secret", () => {
    const c = configWith(WEB("https://dash.example.com"));
    assert.deepEqual(
      checkWebEnv(c, {}).map((i) => i.path),
      ["web.auth.client_id_env", "web.auth.client_secret_env", "web.auth.session_secret_env"],
    );
    assert.deepEqual(checkWebEnv(c, { ...ENV, TEST_SESSION_SECRET: "short" }).map((i) => i.message), ["env var TEST_SESSION_SECRET must be at least 32 characters"]);
    assert.deepEqual(checkWebEnv(c, ENV), []);
    assert.deepEqual(checkWebEnv(parseConfig(FIXTURE), {}), []);
  });
});
