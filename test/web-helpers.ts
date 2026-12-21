/**
 * The web test harness: a local fake OpenID Connect issuer (discovery, JWKS, token endpoint; ID tokens
 * signed with a test RSA key), the real web server with the real login gate, and the login walk.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { createWebAuth, type ProviderEndpoints } from "../src/auth/index.ts";
import { parseConfig, webAuthSecrets, type SpendConfig } from "../src/config/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { startWeb } from "../src/web.ts";
import { FIXTURES, refuseUnlessTestDatabase } from "./helpers.ts";

export const CLIENT_ID = "test-client.apps.example.com";
export const CLIENT_SECRET = "placeholder-client-SECRET-1";
export const SESSION_SECRET = "placeholder-session-SECRET-0123456789abcdef";
export const ENV = { TEST_OIDC_CLIENT_ID: CLIENT_ID, TEST_OIDC_CLIENT_SECRET: CLIENT_SECRET, TEST_SESSION_SECRET: SESSION_SECRET };
export const FIXTURE = readFileSync(join(FIXTURES, "highwater.yaml"), "utf8");

export const WEB = (publicUrl: string, extra = "") => `
web:
  public_url: ${publicUrl}
  auth:
    provider: google
    allowed_domains: [example.com, example.org]
    client_id_env: TEST_OIDC_CLIENT_ID
    client_secret_env: TEST_OIDC_CLIENT_SECRET
    session_secret_env: TEST_SESSION_SECRET
${extra}`;

/** The test login: alex@example.com (the fake issuer's default user) is authorized and an admin unless a test says otherwise. */
export const DEFAULT_ADMIN = "alex@example.com";

/** web.auth.authorized_users and web.auth.authorized_admins lines for WEB(). */
export const accessLists = (authorizedUsers: string[], authorizedAdmins: string[] = []) => `    authorized_users: ${JSON.stringify(authorizedUsers)}\n    authorized_admins: ${JSON.stringify(authorizedAdmins)}\n`;

/** The base config (or `yaml`) plus a web block. */
export const configWith = (web: string, yaml = FIXTURE): SpendConfig => parseConfig(`${yaml}\n${web}`);

export const b64url = (b: Buffer) => b.toString("base64url");
export const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

/** A fake OpenID Connect issuer. `claims` reshapes the next ID token (per test). */
export async function fakeIssuer() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const codes = new Map<string, { nonce: string; challenge: string; redirectUri: string }>();
  const state = { claims: (c: Record<string, unknown>) => c, tokenCalls: 0, lastIdToken: "" };
  let base = "";
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", base);
    if (u.pathname === "/.well-known/openid-configuration") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` }));
      return;
    }
    if (u.pathname === "/jwks") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (u.pathname === "/authorize") {
      // The user signs in at the provider; it sends the browser back with a one-time code.
      const p = u.searchParams;
      assert.equal(p.get("response_type"), "code");
      assert.equal(p.get("code_challenge_method"), "S256");
      assert.equal(p.get("client_id"), CLIENT_ID);
      const code = b64url(randomBytes(12));
      codes.set(code, { nonce: p.get("nonce") ?? "", challenge: p.get("code_challenge") ?? "", redirectUri: p.get("redirect_uri") ?? "" });
      const back = new URL(p.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", p.get("state") ?? "");
      res.writeHead(302, { Location: back.toString() }).end();
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      state.tokenCalls++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const f = new URLSearchParams(body);
      const c = codes.get(f.get("code") ?? "");
      codes.delete(f.get("code") ?? "");
      const verifierOk = c && b64url(createHash("sha256").update(f.get("code_verifier") ?? "").digest()) === c.challenge;
      if (!c || !verifierOk || f.get("client_secret") !== CLIENT_SECRET || f.get("redirect_uri") !== c.redirectUri || f.get("grant_type") !== "authorization_code") {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = state.claims({ iss: base, aud: CLIENT_ID, sub: "1001", email: "alex@example.com", email_verified: true, hd: "example.com", nonce: c.nonce, iat: now, exp: now + 3600 });
      const idToken = await sign(privateKey, claims);
      state.lastIdToken = idToken;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "placeholder-access-token", token_type: "Bearer", expires_in: 3600, id_token: idToken }));
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listen(server);
  base = `http://127.0.0.1:${port}`;
  return { base, server, state, endpoints: (): ProviderEndpoints => ({ issuer: base, issuers: [base], domainClaim: "hd" }) };
}

function sign(key: CryptoKey, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test-key" }).sign(key);
}

export type FakeIssuer = Awaited<ReturnType<typeof fakeIssuer>>;

/**
 * One running app: the real web server with the real auth gate, pointed at the fake issuer. `dbUrl`
 * defaults to a database that is not there (the gate needs none); `yaml` replaces the base test config. `reviewDbUrl`:
 * the review login, with which admins may mark charges as company (none by default).
 */
export async function app(issuer: FakeIssuer, o: { dbUrl?: string; yaml?: string; authorizedUsers?: string[]; authorizedAdmins?: string[]; reviewDbUrl?: string; now?: () => Date } = {}) {
  const logs: Record<string, unknown>[] = [];
  const log = (m: Record<string, unknown>) => logs.push(m);
  const db = connect(o.dbUrl ?? "postgres://127.0.0.1:1/none_test");
  // Pick the port first: the public URL (and the redirect URI) must name it.
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const config = configWith(WEB(`http://localhost:${port}`, accessLists(o.authorizedUsers ?? [DEFAULT_ADMIN], o.authorizedAdmins ?? [DEFAULT_ADMIN])), o.yaml);
  const auth = createWebAuth({ web: config.web, secrets: webAuthSecrets(config, ENV), log, provider: issuer.endpoints() });
  const reviewDb = o.reviewDbUrl ? connect(o.reviewDbUrl) : null;
  const server = startWeb({ config, db, port, log, auth, reviewDb, ...(o.now ? { now: o.now } : {}) });
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    /** The configured public URL: what a browser on the page sends as Origin. */
    publicUrl: `http://localhost:${port}`,
    logs,
    server,
    async close() {
      server.close();
      await db.end();
      await reviewDb?.end();
    },
  };
}

export const cookiesOf = (res: Response): Record<string, string> => Object.fromEntries(res.headers.getSetCookie().map((c) => [c.split("=")[0], c]));
export const cookieHeader = (set: Record<string, string>) => Object.values(set).map((c) => c.split(";")[0]).join("; ");
export const get = (url: string, cookie = "") => fetch(url, { redirect: "manual", headers: cookie ? { cookie } : {} });

/** Walk the login: /auth/login -> issuer /authorize -> our /auth/callback. `tamper` edits the callback URL. */
export async function login(a: { url: string }, tamper: (cb: URL) => void = () => {}, opts: { dropLoginCookie?: boolean } = {}) {
  const start = await get(`${a.url}/auth/login?return_to=%2Freports`);
  assert.equal(start.status, 302);
  const loginCookies = cookiesOf(start);
  const atIssuer = await get(start.headers.get("location") ?? "");
  assert.equal(atIssuer.status, 302);
  const cb = new URL(atIssuer.headers.get("location") ?? "");
  // The public URL names localhost; reach the same listener by IP.
  cb.hostname = "127.0.0.1";
  tamper(cb);
  const res = await get(cb.toString(), opts.dropLoginCookie ? "" : cookieHeader(loginCookies));
  return { res, start, body: await res.text() };
}

export const SESSION = "__Host-highwater_session";

/** Sign in as `email` (an allowed domain) through the real login walk; the cookies the callback left, as a Cookie header. */
export async function signIn(a: { url: string }, issuer: FakeIssuer, email: string): Promise<string> {
  const prev = issuer.state.claims;
  issuer.state.claims = (c) => prev({ ...c, email });
  try {
    const { res } = await login(a);
    return res.headers.getSetCookie().filter((c) => !/Max-Age=0/i.test(c)).map((c) => c.split(";")[0]).join("; ");
  } finally {
    issuer.state.claims = prev;
  }
}

/**
 * A dashboard over a real local Postgres: a fresh schema, `seed`, the app behind the real login gate, a signed-in
 * session, and a page reader. Refuses any database whose name does not say it is a test one.
 */
export async function dashboard(dbUrl: string, migrations: string, yaml: string, seed: (db: Db) => Promise<void>) {
  refuseUnlessTestDatabase(dbUrl);
  const admin = connect(dbUrl);
  await admin.query("drop schema if exists public cascade; create schema public");
  await migrate(admin, migrations);
  await seed(admin);
  const issuer = await fakeIssuer();
  const a = await app(issuer, { dbUrl, yaml });
  const { res } = await login(a);
  const session = cookiesOf(res)[SESSION];
  const cookie = cookieHeader({ [SESSION]: session });
  const page = async (path: string) => {
    const r = await get(`${a.url}${path}`, cookie);
    return { status: r.status, headers: r.headers, body: await r.text() };
  };
  return {
    admin,
    issuer,
    a,
    session,
    cookie,
    page,
    async close() {
      await a.close();
      issuer.server.close();
      await admin.end();
    },
  };
}
export type Dashboard = Awaited<ReturnType<typeof dashboard>>;

/** The parts of Playwright the browser tests drive (it is not a dependency: CI skips those tests when it is missing). */
export interface PwPage {
  goto(url: string): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  click(selector: string): Promise<void>;
  waitForFunction<A>(fn: (arg: A) => boolean, arg: A, opts?: { timeout?: number }): Promise<unknown>;
  keyboard: { press(key: string): Promise<void> };
  mouse: { move(x: number, y: number): Promise<void> };
  goBack(): Promise<unknown>;
  reload(): Promise<unknown>;
  url(): string;
  on(event: "console", fn: (m: { text(): string }) => void): void;
  screenshot(o: { path: string; fullPage?: boolean }): Promise<unknown>;
}
export interface PwBrowser {
  newContext(o: { viewport: { width: number; height: number }; colorScheme?: "light" | "dark" }): Promise<{ addCookies(c: { name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; sameSite: "Lax" }[]): Promise<void>; newPage(): Promise<PwPage> }>;
  close(): Promise<void>;
}
export interface Pw {
  chromium: { launch(o: { headless: boolean; executablePath?: string }): Promise<PwBrowser> };
}

/** Playwright from PLAYWRIGHT_MODULE (a path) or the package, or null with the reason; PLAYWRIGHT_CHROMIUM picks the browser binary. */
export async function playwright(): Promise<{ pw: Pw | null; why: string }> {
  const spec = process.env.PLAYWRIGHT_MODULE ?? "playwright";
  try {
    const mod: { default?: Pw } & Partial<Pw> = await import(spec);
    const pw = mod.chromium ? { chromium: mod.chromium } : mod.default ?? null;
    return { pw, why: pw ? "" : `${spec} has no chromium` };
  } catch (e) {
    return { pw: null, why: `Playwright not available (${spec}): ${(e as Error).message.split("\n")[0]}` };
  }
}

/**
 * A headless browser and a page signed in as `session` (the Set-Cookie value), at `viewport`, in `colorScheme` (default
 * light), with the cookie for `host` (127.0.0.1, or localhost to browse at the public URL as a real visitor does).
 */
export async function signedInPage(pw: Pw, session: string, viewport = { width: 1440, height: 900 }, colorScheme: "light" | "dark" = "light", host = "127.0.0.1"): Promise<{ browser: PwBrowser; p: PwPage }> {
  const browser = await pw.chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {}) });
  const ctx = await browser.newContext({ viewport, colorScheme });
  await ctx.addCookies([{ name: SESSION, value: session.split(";")[0].slice(SESSION.length + 1), domain: host, path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
  return { browser, p: await ctx.newPage() };
}
