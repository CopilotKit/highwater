/**
 * The MCP real-surface test harness (S08 owns it; later slots only import it):
 *   - mcpBase: a fresh test database with the three real logins (test/mcp-db.ts), the fake OIDC issuer, the parsed
 *     config (a live object: tests mutate config.web.auth and config.web.mcp), the real login gate, a Sealer over the
 *     test session secret and a movable clock;
 *   - mountGated: a plain node:http server on the base's port that runs `public` handlers, then the real login gate,
 *     then `gated` handlers (real HTTP, real gate, real handlers). test/mcp-app.ts (S09) returns the same McpTarget
 *     from the real startWeb;
 *   - oauthOnly / sdkClient: the official SDK's OAuth flow (discovery, registration, sign-in, consent, code exchange)
 *     driven with no browser: the provider's redirectToAuthorization walks the consent page with the signed-in cookie;
 *   - deviceFlow: the device grant, with the owner's approval on /oauth/device;
 *   - rawToken / registerClient / signInAs: direct posts, for every error assertion (the SDK retries on invalid_grant).
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Sealer } from "../src/auth/cookies.ts";
import { createWebAuth, type WebAuth, type WebUser } from "../src/auth/index.ts";
import { webAuthSecrets, type SpendConfig, type WebMcpConfig } from "../src/config/index.ts";
import type { Db } from "../src/db.ts";
import { freshMcpDb } from "./mcp-db.ts";
import { accessLists, configWith, DEFAULT_ADMIN, ENV, fakeIssuer, FIXTURE, listen, SESSION_SECRET, signIn, WEB, type FakeIssuer } from "./web-helpers.ts";

/** The regular (non-admin) test person; DEFAULT_ADMIN (alex@example.com) is the admin. */
export const REGULAR = "avery@example.com";
export { DEFAULT_ADMIN };

/** A redirect URI on loopback that nothing listens on: the harness reads the code from the Location header. */
export const TEST_REDIRECT = "http://127.0.0.1:53682/callback";

export interface Clock {
  now: Date;
  advance(ms: number): void;
}

export interface McpBaseOptions {
  /** A `_test` database URL (its schema is dropped and rebuilt). */
  dbUrl: string;
  /** The base config text (default: the fixture; DASH_YAML plus additions when a test seeds seedDashboard). */
  yaml?: string;
  /** Extra lines inside the `web:` block (indented two spaces). */
  extraWeb?: string;
  /** web.auth.authorized_users (default: the admin and the regular person). */
  people?: string[];
  /** web.auth.authorized_admins (default: the admin). */
  admins?: string[];
  /** web.mcp settings over the defaults; the harness sets enabled: true and admin_scope_grantable: true unless given. */
  mcp?: Partial<WebMcpConfig>;
}

export interface McpBase {
  /** The live config object: the server reads web.auth and web.mcp on every request. */
  config: SpendConfig;
  auth: WebAuth;
  sealer: Sealer;
  clock: Clock;
  /** The app clock (clock.now). */
  now: () => Date;
  logs: Record<string, unknown>[];
  log: (m: Record<string, unknown>) => void;
  issuer: FakeIssuer;
  /** Schema owner, highwater_ro and highwater_mcp pools (test/mcp-db.ts). */
  owner: Db;
  ro: Db;
  mcp: Db;
  urls: { owner: string; ro: string; mcp: string };
  /** The port picked for the server (the public URL names it). */
  port: number;
  /** web.public_url: http://127.0.0.1:<port>. */
  publicUrl: string;
  close(): Promise<void>;
}

/** A running server for the MCP tests: mountGated here, mcpApp in test/mcp-app.ts (S09). */
export interface McpTarget {
  /** Where the test reaches the listener. */
  url: string;
  /** web.public_url (the same listener). */
  publicUrl: string;
  base: McpBase;
  close(): Promise<void>;
}

/** A handler set as oauthRoutes, the device routes, grantsRoutes and createMcp return. */
export interface Handlers {
  public?(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  gated?(req: IncomingMessage, res: ServerResponse, url: URL, user: WebUser): Promise<boolean>;
}

const yamlValue = (v: unknown) => JSON.stringify(v);

/** The `  mcp:` block for WEB(). */
function mcpBlock(m: Partial<WebMcpConfig>): string {
  const lines = Object.entries(m).map(([k, v]) => `    ${k}: ${yamlValue(v)}`);
  return lines.length ? `  mcp:\n${lines.join("\n")}\n` : "";
}

export async function mcpBase(o: McpBaseOptions): Promise<McpBase> {
  const db = await freshMcpDb(o.dbUrl);
  const issuer = await fakeIssuer();
  const logs: Record<string, unknown>[] = [];
  const log = (m: Record<string, unknown>) => {
    logs.push(m);
  };
  // Pick the port first: the public URL (and so the /mcp resource and the redirect for sign-in) must name it.
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const publicUrl = `http://127.0.0.1:${port}`;
  const people = o.people ?? [DEFAULT_ADMIN, REGULAR];
  const admins = o.admins ?? [DEFAULT_ADMIN];
  const mcp: Partial<WebMcpConfig> = { enabled: true, admin_scope_grantable: true, ...o.mcp };
  const config = configWith(WEB(publicUrl, accessLists(people, admins) + mcpBlock(mcp) + (o.extraWeb ?? "")), o.yaml ?? FIXTURE);
  const webAuth = createWebAuth({ web: config.web, secrets: webAuthSecrets(config, ENV), log, provider: issuer.endpoints() });
  const clock: Clock = {
    now: new Date(),
    advance(ms: number) {
      this.now = new Date(this.now.getTime() + ms);
    },
  };
  return {
    config,
    auth: webAuth,
    sealer: new Sealer(SESSION_SECRET),
    clock,
    now: () => clock.now,
    logs,
    log,
    issuer,
    owner: db.owner,
    ro: db.ro,
    mcp: db.mcp,
    urls: db.urls,
    port,
    publicUrl,
    async close() {
      issuer.server.close();
      await db.close();
    },
  };
}

/** Run `handlers` behind the real login gate on the base's port: public handlers, then the gate, then gated handlers, else 404. */
export async function mountGated(base: McpBase, handlers: Handlers[]): Promise<McpTarget> {
  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", base.publicUrl);
      for (const h of handlers) if (h.public && (await h.public(req, res, url))) return;
      const user = await base.auth.gate(req, res, url);
      if (!user) return;
      for (const h of handlers) if (h.gated && (await h.gated(req, res, url, user))) return;
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
    } catch (e) {
      base.log({ event: "test_server_error", error: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise<void>((r) => server.listen(base.port, "127.0.0.1", () => r()));
  return {
    url: base.publicUrl,
    publicUrl: base.publicUrl,
    base,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await base.close();
    },
  };
}

/** A signed-in session for `email` through the real login walk (fake issuer), as a Cookie header. */
export function signInAs(target: McpTarget, email: string): Promise<string> {
  return signIn({ url: target.url }, target.base.issuer, email);
}

// ---------- page forms ----------

const unescapeHtml = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _);

/** The consent page's form: its action, hidden fields and the scope boxes it offers (and which are ticked). */
export function consentForm(html: string): { action: string; hidden: Record<string, string>; boxes: string[]; ticked: string[] } {
  const action = unescapeHtml(/<form method="post" action="([^"]*)"/.exec(html)?.[1] ?? "");
  const hidden: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) hidden[unescapeHtml(m[1])] = unescapeHtml(m[2]);
  const boxes: string[] = [];
  const ticked: string[] = [];
  for (const m of html.matchAll(/<input type="checkbox" name="scope_ok" value="([^"]*)"( checked)?>/g)) {
    boxes.push(unescapeHtml(m[1]));
    if (m[2]) ticked.push(unescapeHtml(m[1]));
  }
  return { action, hidden, boxes, ticked };
}

/** Post a consent form: approve with `scopes` ticked (default: every box offered), or deny. */
export async function postConsent(target: McpTarget, cookie: string, html: string, o: { decision?: "approve" | "deny"; scopes?: string[] } = {}): Promise<Response> {
  const f = consentForm(html);
  assert.ok(f.action, "the page has a consent form");
  const body = new URLSearchParams(f.hidden);
  for (const s of o.scopes ?? f.boxes) body.append("scope_ok", s);
  body.set("decision", o.decision ?? "approve");
  return fetch(`${target.url}${f.action}`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body });
}

// ---------- the SDK client's OAuth provider ----------

export interface SdkOptions {
  /** Who signs in at the consent step (default: the admin). */
  as?: string;
  /** Scopes the client asks for (default: highwater:read). */
  scopes?: string[];
  /** Registration metadata over the defaults (client name, redirect, auth method none). */
  clientMetadata?: Partial<OAuthClientMetadata>;
  /** The boxes to tick at consent (default: every box offered). */
  approve?: string[];
}

/** An in-memory OAuthClientProvider whose redirectToAuthorization signs in and approves the consent page over HTTP. */
export class TestOAuthProvider implements OAuthClientProvider {
  private info: OAuthClientInformationMixed | undefined;
  private stored: OAuthTokens | undefined;
  private verifier = "";
  /** The last authorization code the consent POST returned. */
  code: string | null = null;
  /** The last consent page seen (HTML). */
  consentHtml = "";
  private readonly target: McpTarget;
  private readonly cookie: string;
  private readonly meta: OAuthClientMetadata;
  private readonly approve: string[] | undefined;

  constructor(target: McpTarget, cookie: string, o: SdkOptions) {
    this.target = target;
    this.cookie = cookie;
    this.approve = o.approve;
    this.meta = { client_name: "Test bot", redirect_uris: [TEST_REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", ...o.clientMetadata };
  }

  get redirectUrl(): string {
    return String(this.meta.redirect_uris[0]);
  }
  get clientMetadata(): OAuthClientMetadata {
    return this.meta;
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.stored;
  }
  saveTokens(t: OAuthTokens) {
    this.stored = t;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const page = await fetch(authorizationUrl, { redirect: "manual", headers: { cookie: this.cookie } });
    const html = await page.text();
    if (page.status !== 200) throw new Error(`authorize answered ${page.status} ${page.headers.get("location") ?? html.slice(0, 200)}`);
    this.consentHtml = html;
    const done = await postConsent(this.target, this.cookie, html, { scopes: this.approve });
    const location = done.headers.get("location") ?? "";
    const code = location ? new URL(location).searchParams.get("code") : null;
    if (done.status !== 302 || !code) throw new Error(`consent answered ${done.status} ${location}`);
    this.code = code;
  }
}

export interface OAuthOnlyResult {
  provider: TestOAuthProvider;
  tokens: OAuthTokens;
  clientId: string;
  /** The session cookie of the person who consented. */
  cookie: string;
}

/**
 * The SDK's OAuth flow up to tokens, without connecting to /mcp (plan drift item 16): the scope is passed to auth()
 * explicitly, because the 401's scope names only highwater:read and the SDK prefers it to the client's own.
 */
export async function oauthOnly(target: McpTarget, o: SdkOptions = {}): Promise<OAuthOnlyResult> {
  const cookie = await signInAs(target, o.as ?? DEFAULT_ADMIN);
  const provider = new TestOAuthProvider(target, cookie, o);
  const serverUrl = `${target.publicUrl}/mcp`;
  const scope = (o.scopes ?? ["highwater:read"]).join(" ");
  assert.equal(await auth(provider, { serverUrl, scope }), "REDIRECT");
  assert.ok(provider.code, "consent returned a code");
  assert.equal(await auth(provider, { serverUrl, scope, authorizationCode: provider.code }), "AUTHORIZED");
  const tokens = provider.tokens();
  const info = provider.clientInformation();
  assert.ok(tokens && info, "the provider holds tokens and client information");
  return { provider, tokens, clientId: info.client_id, cookie };
}

/** oauthOnly, then an SDK Client connected to /mcp over Streamable HTTP with the stored token (needs S09's /mcp). */
export async function sdkClient(target: McpTarget, o: SdkOptions = {}): Promise<OAuthOnlyResult & { client: Client; close(): Promise<void> }> {
  const got = await oauthOnly(target, o);
  const client = new Client({ name: "highwater-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${target.publicUrl}/mcp`), { authProvider: got.provider });
  await client.connect(transport);
  return { ...got, client, close: () => client.close() };
}

// ---------- raw posts ----------

export interface RawAnswer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

async function answer(r: Response): Promise<RawAnswer> {
  const text = await r.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { text };
  }
  return { status: r.status, body, headers: r.headers };
}

/** POST a form to an OAuth endpoint (default /oauth/token). */
export async function rawToken(target: McpTarget, form: Record<string, string>, o: { path?: string; headers?: Record<string, string> } = {}): Promise<RawAnswer> {
  return answer(await fetch(`${target.url}${o.path ?? "/oauth/token"}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...o.headers }, body: new URLSearchParams(form) }));
}

/** POST /oauth/register with `metadata` (default: a loopback client). */
export async function registerClient(target: McpTarget, metadata: Record<string, unknown> = {}): Promise<RawAnswer> {
  return answer(
    await fetch(`${target.url}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test bot", redirect_uris: [TEST_REDIRECT], ...metadata }) }),
  );
}

// ---------- device grant ----------

export interface DeviceFlow {
  clientId: string;
  deviceCode: string;
  userCode: string;
  /** Poll /oauth/token with the device code (as `clientId`, or another client's id). */
  poll(clientId?: string): Promise<RawAnswer>;
  /** The owner opens /oauth/device with the user code, signed in as `as`: the page (consent or error). */
  open(as?: string): Promise<{ status: number; html: string; cookie: string }>;
  /** Open, then approve (ticking `scopes`, default every box) or deny. */
  decide(o?: { as?: string; decision?: "approve" | "deny"; scopes?: string[] }): Promise<{ status: number; html: string }>;
}

/** Register a device-grant client (or reuse `clientId`) and start the device grant with an explicit `scope` field. */
export async function deviceFlow(target: McpTarget, o: { scopes?: string[]; clientId?: string } = {}): Promise<DeviceFlow> {
  let clientId = o.clientId;
  if (!clientId) {
    const reg = await registerClient(target, { client_name: "Headless bot", redirect_uris: [], grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    clientId = String(reg.body.client_id);
  }
  const start = await rawToken(target, { client_id: clientId, scope: (o.scopes ?? ["highwater:read"]).join(" "), resource: `${target.publicUrl}/mcp` }, { path: "/oauth/device_authorization" });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const deviceCode = String(start.body.device_code);
  const userCode = String(start.body.user_code);
  const owner = clientId;
  const open = async (as = DEFAULT_ADMIN) => {
    const cookie = await signInAs(target, as);
    const r = await fetch(`${target.url}/oauth/device?user_code=${encodeURIComponent(userCode)}`, { redirect: "manual", headers: { cookie } });
    return { status: r.status, html: await r.text(), cookie };
  };
  return {
    clientId,
    deviceCode,
    userCode,
    poll: (as = owner) => rawToken(target, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: as }),
    open,
    async decide(d = {}) {
      const page = await open(d.as);
      assert.equal(page.status, 200, page.html);
      const r = await postConsent(target, page.cookie, page.html, { decision: d.decision, scopes: d.scopes });
      return { status: r.status, html: await r.text() };
    },
  };
}
