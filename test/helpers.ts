import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { aiMonitorConfig, type Config } from "../src/ai-config.ts";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FetchLike, Watch } from "../src/types.ts";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

/** Wed 2026-12-09 09:05 PST. */
export const NOW = new Date("2026-12-09T17:05:00Z");
/** Retry waits that return at once: tests never really sleep. */
export const noSleep = async (_ms: number): Promise<void> => {};

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

/** The validated test config (test/fixtures/highwater.yaml). */
export function fixtureSpendConfig(): SpendConfig {
  return parseConfig(readFileSync(join(FIXTURES, "highwater.yaml"), "utf8"));
}

/** The AI key monitor's view of the test config. */
export function fixtureConfig(): Config {
  return aiMonitorConfig(fixtureSpendConfig());
}

export interface FakeFetch {
  fetch: FetchLike;
  calls: string[];
  /** Make a platform fail with this HTTP status (null = recover). */
  failPlatform(host: "openrouter.ai" | "api.openai.com", status: number | null): void;
}

/**
 * A GET /api/v1/keys answer from the whole list (`{ data: [...] }`): the keys from the request's offset on, as a server that pages by offset
 * answers (the last page is the empty one past the end).
 */
export function keysFrom(url: URL, list: unknown): unknown {
  const data = (list as { data?: unknown } | null)?.data;
  // A body of another shape is served as it is: a test of a changed API.
  return Array.isArray(data) ? { data: data.slice(Number(url.searchParams.get("offset") ?? 0)) } : list;
}

/** Serves the recorded-shape fixtures by URL. Unknown URLs return 404. */
export function fakeFetch(): FakeFetch {
  const calls: string[] = [];
  const fails = new Map<string, number>();
  const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const fail = fails.get(u.host);
    if (fail != null) return respond(fail, { error: { message: "denied" } });
    if (u.host === "openrouter.ai") {
      if (u.pathname === "/api/v1/credits") return respond(200, fixture("openrouter-credits.json"));
      if (u.pathname === "/api/v1/keys") {
        const offset = Number(u.searchParams.get("offset") ?? 0);
        return respond(200, offset === 0 ? fixture("openrouter-keys.json") : { data: [] });
      }
    }
    if (u.host === "api.openai.com") {
      if (u.pathname === "/v1/organization/projects") return respond(200, fixture("openai-projects.json"));
      const m = u.pathname.match(/^\/v1\/organization\/projects\/([^/]+)\/api_keys$/);
      if (m) {
        try {
          return respond(200, fixture(`openai-keys-${m[1]}.json`));
        } catch {
          return respond(200, { object: "list", data: [], has_more: false });
        }
      }
      // Hard spend limits (GET /organization/spend_limit, /organization/projects/{id}/spend_limit): a project with no
      // recorded limit answers 404, like a project that has none set.
      if (u.pathname === "/v1/organization/spend_limit") return respond(200, fixture("openai-org-spend-limit.json"));
      const sl = u.pathname.match(/^\/v1\/organization\/projects\/([^/]+)\/spend_limit$/);
      if (sl) {
        try {
          return respond(200, fixture(`openai-spend-limit-${sl[1]}.json`));
        } catch {
          return respond(404, { error: { message: "not found" } });
        }
      }
      if (u.pathname === "/v1/organization/costs") {
        return respond(200, fixture(u.searchParams.get("page") === "page_2" ? "openai-costs-page2.json" : "openai-costs-page1.json"));
      }
    }
    return respond(404, {});
  };
  return {
    fetch: fetchImpl,
    calls,
    failPlatform(host, status) {
      if (status == null) fails.delete(host);
      else fails.set(host, status);
    },
  };
}

/** A watch with safe defaults for unit tests. */
export function watch(over: Partial<Watch> = {}): Watch {
  return {
    id: "test#key#1",
    platform: "openrouter",
    kind: "key",
    name: "test-key",
    ref: "1",
    owner: null,
    ownerPersonId: null,
    ownerSlackId: null,
    project: null,
    team: null,
    limitUsd: null,
    remainingUsd: null,
    spend24hUsd: null,
    spend7dUsd: null,
    resetAt: null,
    resetLabel: null,
    enforced: true,
    disabled: false,
    createdAt: null,
    source: "api",
    consoleUrl: "https://example.invalid",
    notes: [],
    ...over,
  };
}

/** Postgres suites drop schema public: refuse unless the database name ends in _test. */
export function refuseUnlessTestDatabase(url: string): void {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!/_test$/.test(name)) throw new Error(`refusing to drop schema public in database "${name}": TEST_DATABASE_URL must name a database ending in _test`);
}
