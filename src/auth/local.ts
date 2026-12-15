import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { checkWebEnv, ConfigError, webAuthSecrets, type SpendConfig } from "../config/index.ts";
import type { LogFn } from "../types.ts";
import { createWebAuth, type WebAuth, type WebUser } from "./index.ts";
import { isAdmin, type AccessLists } from "./policy.ts";

/**
 * Local mode: the dashboard with no sign-in, for one person on their own machine (docker compose up -d). On only when
 * HIGHWATER_LOCAL is exactly "1"; any other value, or none, leaves the configured login (web.auth) as it is.
 *
 * Local on both sides: the server binds 127.0.0.1 and serves only requests whose socket peer is loopback, whose Host
 * is localhost, 127.0.0.1 or [::1] (no DNS rebinding), and that carry no proxy header (X-Forwarded-For, Forwarded,
 * X-Real-IP, Via: a proxy on this machine connects from loopback for someone else). In a container, published-port traffic arrives from the bridge, not from loopback: there
 * HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1 states that the host publishes the port on its own 127.0.0.1 only (compose.yaml
 * does), and the server then binds all of the container's addresses and serves loopback and the container's default
 * gateway only: that is where the host's published traffic arrives, read from /proc/net/route at start. No gateway
 * there, or the setting outside a container, and it refuses to start. Local mode refuses to start at all where a host
 * or the config says this is a deployment (localModeProblems).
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
  "CLOUD_RUN_JOB",
  "WEBSITE_SITE_NAME",
  "CONTAINER_APP_NAME",
  "NOMAD_ALLOC_ID",
  "KOYEB_APP_NAME",
  "KOYEB_SERVICE_NAME",
  "AWS_LAMBDA_FUNCTION_NAME",
  "ECS_CONTAINER_METADATA_URI_V4",
  "VERCEL",
] as const;

export interface LocalMode {
  /** The address the server binds: 127.0.0.1, or 0.0.0.0 in a container whose port the host publishes on loopback. */
  host: string;
  /** HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1, in a container: the default gateway is served too. */
  containerPublished: boolean;
  /** The container's default gateway (dotted IPv4), where host-published traffic arrives; null unless containerPublished. */
  gateway: string | null;
}

/** Where to find the default gateway, and whether this runs in a container. Tests pass both. */
export interface LocalHost {
  inContainer: boolean;
  /** The text of /proc/net/route; null when it cannot be read. Read from the file when left out. */
  routes?: string | null;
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

/** /proc/net/route, or null (not Linux, or unreadable). */
function readRoutes(): string | null {
  try {
    return readFileSync("/proc/net/route", "utf8");
  } catch {
    return null;
  }
}

/**
 * The default gateway from /proc/net/route: the up route (flag 0x1) with a gateway (0x2) to destination 00000000.
 * Addresses there are little-endian hex: 0129C70A is 10.199.41.1. Null when there is none, or the text is not that.
 */
export function defaultGateway(routes: string | null | undefined): string | null {
  for (const line of (routes ?? "").split("\n").slice(1)) {
    const [, dest, gw, flags] = line.trim().split(/\s+/);
    if (dest !== "00000000" || !/^[0-9A-Fa-f]{8}$/.test(gw ?? "") || !/^[0-9A-Fa-f]{1,4}$/.test(flags ?? "")) continue;
    if ((Number.parseInt(flags, 16) & 0x3) !== 0x3 || gw === "00000000") continue;
    return [6, 4, 2, 0].map((i) => Number.parseInt(gw.slice(i, i + 2), 16)).join(".");
  }
  return null;
}

const routesOf = (o: LocalHost): string | null => ("routes" in o ? (o.routes ?? null) : readRoutes());

/** Why local mode must not start here: a production marker, a public URL, or the container setting outside a container. */
export function localModeProblems(config: SpendConfig, env: Record<string, string | undefined>, o: LocalHost): string[] {
  const out: string[] = [];
  if (env.NODE_ENV === "production") out.push("NODE_ENV is production");
  for (const k of PRODUCTION_MARKERS) if (env[k]?.trim()) out.push(`${k} is set (a hosting platform)`);
  if (config.web.public_url && !LOOPBACK_URL_HOSTS.has(new URL(config.web.public_url).hostname)) out.push(`web.public_url is not on this machine (${new URL(config.web.public_url).host})`);
  if (env[LOCAL_PUBLISHED_ENV] === "1" && !o.inContainer) out.push(`${LOCAL_PUBLISHED_ENV}=1 is only for a container whose port the host publishes on 127.0.0.1`);
  // Fail closed: without the gateway, the host's published traffic cannot be told apart from anyone else's.
  if (env[LOCAL_PUBLISHED_ENV] === "1" && o.inContainer && !defaultGateway(routesOf(o))) out.push("no default gateway in /proc/net/route, so the host's published traffic cannot be told apart");
  return out;
}

/** The bind address local mode uses. */
export function localMode(env: Record<string, string | undefined>, o: LocalHost): LocalMode {
  const containerPublished = env[LOCAL_PUBLISHED_ENV] === "1" && o.inContainer;
  return { host: containerPublished ? "0.0.0.0" : "127.0.0.1", containerPublished, gateway: containerPublished ? defaultGateway(routesOf(o)) : null };
}

const v4 = (addr: string): number[] | null => {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(addr);
  return m ? m.slice(1).map(Number) : null;
};

export function isLoopbackAddress(addr: string): boolean {
  const a = v4(addr);
  return a ? a[0] === 127 : addr === "::1";
}

/** Why the server must not listen on `host` in local mode, or null. Checked again by startWeb before it listens. */
export function localBindProblem(host: string, m: LocalMode): string | null {
  if (isLoopbackAddress(host)) return null;
  if (m.containerPublished && (host === "0.0.0.0" || host === "::")) return null;
  return `local mode binds loopback only; refusing to listen on ${host}`;
}

/** The socket peer local mode serves: loopback, or in a loopback-published container its default gateway, exactly. */
export function localPeerAllowed(addr: string | undefined, m: LocalMode): boolean {
  if (!addr) return false;
  if (isLoopbackAddress(addr)) return true;
  const a = v4(addr);
  return m.containerPublished && m.gateway !== null && a !== null && a.join(".") === m.gateway;
}

/** The Host a request to this machine carries: localhost, 127.0.0.1 or [::1], with an optional port. */
const LOCAL_HOST_HEADER = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/** Headers a proxy adds. Local mode serves no proxied request: a proxy on this machine connects from loopback. */
export const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip", "via"] as const;

/**
 * Why local mode refuses this request, or null to serve it. Its socket peer must be one local mode serves, its Host
 * must name this machine (a DNS-rebound name does not), and it must carry no proxy header (a reverse proxy, tunnel or
 * tailscale serve on this machine connects from loopback for someone else).
 */
export function localRequestRefusal(req: Pick<IncomingMessage, "headers" | "socket">, m: LocalMode): "peer" | "host" | "proxy_header" | null {
  if (!localPeerAllowed(req.socket.remoteAddress, m)) return "peer";
  if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) return "proxy_header";
  if (!LOCAL_HOST_HEADER.test(req.headers.host ?? "")) return "host";
  return null;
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
export function webLogin(config: SpendConfig, env: Record<string, string | undefined>, log: LogFn, o: LocalHost = { inContainer: inContainer() }): { auth: WebAuth | null; local: LocalMode | null } {
  if (localModeOn(env)) {
    // One read of /proc/net/route for both the check and the mode.
    const host: LocalHost = { inContainer: o.inContainer, routes: routesOf(o) };
    const problems = localModeProblems(config, env, host);
    if (problems.length) throw new ConfigError(problems.map((message) => ({ path: LOCAL_ENV, message: `local mode refused: ${message}` })));
    const local = localMode(env, host);
    log({
      event: "web_local_mode",
      warning: "LOCAL MODE: NO SIGN-IN. Every request from this machine is the local admin and sees everything. Never expose this port.",
      host: local.host,
      container_published: local.containerPublished,
      gateway: local.gateway,
      replaces_web_auth: config.web.auth != null,
    });
    return { auth: createLocalAuth(), local };
  }
  const issues = checkWebEnv(config, env);
  if (issues.length) throw new ConfigError(issues);
  return { auth: config.web.auth ? createWebAuth({ web: config.web, secrets: webAuthSecrets(config, env), log }) : null, local: null };
}
