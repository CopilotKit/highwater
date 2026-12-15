import { existsSync } from "node:fs";
import { checkWebEnv, ConfigError, webAuthSecrets, type SpendConfig } from "../config/index.ts";
import type { LogFn } from "../types.ts";
import { createWebAuth, type WebAuth, type WebUser } from "./index.ts";
import { isAdmin, type AccessLists } from "./policy.ts";

/**
 * Local mode: the dashboard with no sign-in, for one person on their own machine (docker compose up -d). On only when
 * HIGHWATER_LOCAL is exactly "1"; any other value, or none, leaves the configured login (web.auth) as it is.
 *
 * Local on both sides: the server binds 127.0.0.1 and serves only requests whose socket peer is loopback (never
 * X-Forwarded-For or Host). In a container, published-port traffic arrives from the bridge, not from loopback: there
 * HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1 states that the host publishes the port on its own 127.0.0.1 only (compose.yaml
 * does), and the server then binds all of the container's addresses and serves loopback and private-range peers only.
 * That setting is refused outside a container. Local mode refuses to start at all where a host or the config says
 * this is a deployment (localModeProblems).
 */
export const LOCAL_ENV = "HIGHWATER_LOCAL";
export const LOCAL_PUBLISHED_ENV = "HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK";

/** The one local user. Local mode lists it as an authorized user and an admin, so isAdmin (auth/policy.ts) says admin. */
export const LOCAL_EMAIL = "local@localhost";
const LOCAL_ACCESS: AccessLists = { authorized_users: [LOCAL_EMAIL], authorized_admins: [LOCAL_EMAIL] };

/** Env vars that a hosting platform sets: any of them set means this is not someone's own machine. */
export const PRODUCTION_MARKERS = [
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_ENVIRONMENT_NAME",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_PUBLIC_DOMAIN",
  "KUBERNETES_SERVICE_HOST",
  "FLY_APP_NAME",
  "RENDER",
  "DYNO",
  "K_SERVICE",
  "ECS_CONTAINER_METADATA_URI_V4",
  "VERCEL",
] as const;

export interface LocalMode {
  /** The address the server binds: 127.0.0.1, or 0.0.0.0 in a container whose port the host publishes on loopback. */
  host: string;
  /** HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1, in a container: private-range peers (the bridge) are served too. */
  containerPublished: boolean;
}

/** Local mode is asked for: HIGHWATER_LOCAL is exactly "1". "true", "yes", "0" and the rest are not. */
export function localModeOn(env: Record<string, string | undefined>): boolean {
  return env[LOCAL_ENV] === "1";
}

/** Inside a Docker or Podman container. */
export function inContainer(): boolean {
  return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

const LOOPBACK_URL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why local mode must not start here: a production marker, a public URL, or the container setting outside a container. */
export function localModeProblems(config: SpendConfig, env: Record<string, string | undefined>, o: { inContainer: boolean }): string[] {
  const out: string[] = [];
  if (env.NODE_ENV === "production") out.push("NODE_ENV is production");
  for (const k of PRODUCTION_MARKERS) if (env[k]?.trim()) out.push(`${k} is set (a hosting platform)`);
  if (config.web.public_url && !LOOPBACK_URL_HOSTS.has(new URL(config.web.public_url).hostname)) out.push(`web.public_url is not on this machine (${new URL(config.web.public_url).host})`);
  if (env[LOCAL_PUBLISHED_ENV] === "1" && !o.inContainer) out.push(`${LOCAL_PUBLISHED_ENV}=1 is only for a container whose port the host publishes on 127.0.0.1`);
  return out;
}

/** The bind address local mode uses. */
export function localMode(env: Record<string, string | undefined>, o: { inContainer: boolean }): LocalMode {
  const containerPublished = env[LOCAL_PUBLISHED_ENV] === "1" && o.inContainer;
  return { host: containerPublished ? "0.0.0.0" : "127.0.0.1", containerPublished };
}

const v4 = (addr: string): number[] | null => {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(addr);
  return m ? m.slice(1).map(Number) : null;
};

export function isLoopbackAddress(addr: string): boolean {
  const a = v4(addr);
  return a ? a[0] === 127 : addr === "::1";
}

/** 10/8, 172.16/12, 192.168/16, fc00::/7 and fe80::/10: a container bridge or a private network, never the internet. */
export function isPrivateAddress(addr: string): boolean {
  const a = v4(addr);
  if (a) return a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168);
  return /^f[cd][0-9a-f]{0,2}:/i.test(addr) || /^fe[89ab][0-9a-f]?:/i.test(addr);
}

/** Why the server must not listen on `host` in local mode, or null. Checked again by startWeb before it listens. */
export function localBindProblem(host: string, m: LocalMode): string | null {
  if (isLoopbackAddress(host)) return null;
  if (m.containerPublished && (host === "0.0.0.0" || host === "::")) return null;
  return `local mode binds loopback only; refusing to listen on ${host}`;
}

/** The socket peer local mode serves: loopback, or in a loopback-published container the bridge (a private address). */
export function localPeerAllowed(addr: string | undefined, m: LocalMode): boolean {
  if (!addr) return false;
  return isLoopbackAddress(addr) || (m.containerPublished && isPrivateAddress(addr));
}

/** The login gate for local mode: every request is the local user, an admin by the same check as a signed-in one. */
export function createLocalAuth(): WebAuth {
  const user: WebUser = { email: LOCAL_EMAIL, domain: "localhost", admin: isAdmin(LOCAL_EMAIL, LOCAL_ACCESS), local: true };
  return { gate: async () => ({ ...user }) };
}

/**
 * The web command's login: local mode when HIGHWATER_LOCAL=1 (after its refusals, as a ConfigError), else web.auth's
 * login (its env vars checked first), else none.
 */
export function webLogin(config: SpendConfig, env: Record<string, string | undefined>, log: LogFn, o: { inContainer: boolean } = { inContainer: inContainer() }): { auth: WebAuth | null; local: LocalMode | null } {
  if (localModeOn(env)) {
    const problems = localModeProblems(config, env, o);
    if (problems.length) throw new ConfigError(problems.map((message) => ({ path: LOCAL_ENV, message: `local mode refused: ${message}` })));
    const local = localMode(env, o);
    log({
      event: "web_local_mode",
      warning: "LOCAL MODE: NO SIGN-IN. Every request from this machine is the local admin and sees everything. Never expose this port.",
      host: local.host,
      container_published: local.containerPublished,
      replaces_web_auth: config.web.auth != null,
    });
    return { auth: createLocalAuth(), local };
  }
  const issues = checkWebEnv(config, env);
  if (issues.length) throw new ConfigError(issues);
  return { auth: config.web.auth ? createWebAuth({ web: config.web, secrets: webAuthSecrets(config, env), log }) : null, local: null };
}
