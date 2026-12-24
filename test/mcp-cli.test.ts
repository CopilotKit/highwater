/**
 * The MCP wiring of the real CLI (spec sections 9, 11, 13): `highwater web` run as a child process serves the MCP's
 * protected-resource metadata when web.mcp.enabled; `highwater collect` (in-process main) runs MCP housekeeping after
 * the hourly collect, so a queued action request is applied. Also: the production registry builds exactly the 13
 * tools. Real Postgres 18 with the real logins (test/mcp-db.ts). SYNTHETIC values only.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.ts";
import { parseConfig } from "../src/config/index.ts";
import { freshMcpDb, type McpDb } from "./mcp-db.ts";
import { accessLists, configWith, ENV, WEB } from "./web-helpers.ts";

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..");
const DB = process.env.TEST_DATABASE_URL;

const TOOL_NAMES = [
  "acknowledge_alert",
  "action_status",
  "budget_status",
  "card_transactions",
  "data_freshness",
  "excluded_spend",
  "forecast",
  "list_alerts",
  "personal_charges",
  "request_collect",
  "service_spend",
  "spend_summary",
  "subscription_spend",
];

/** No enabled connector, so collect is quick and reads no vendor. */
const BASE = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles, currency: USD }
connectors:
  ci: { type: github, enabled: false, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci, check_kinds: [repo, sku] }
storage: { database_url_env: TEST_WEB_DB }
`;
const MCP_ON = `${accessLists(["alex@example.com", "avery@example.com"], ["alex@example.com"])}  mcp:\n    enabled: true\n`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

let dir = "";
let db: McpDb | null = null;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "hw-mcp-cli-"));
});
after(async () => {
  await db?.close();
});

describe("mcp cli wiring", { skip: !DB && "TEST_DATABASE_URL not set" }, () => {
  test("toolsFor(config) builds exactly the 13 tools, each name once", async () => {
    const { toolsFor, TOOL_FACTORIES } = await import("../src/mcp/tools/index.ts");
    const config = configWith(WEB("https://hw.example.com", MCP_ON));
    const names = toolsFor(config).map((t) => t.name);
    assert.equal(TOOL_FACTORIES.length, 13);
    assert.equal(new Set(names).size, names.length, "no tool name twice");
    assert.deepEqual([...names].sort(), TOOL_NAMES);
  });

  test("web: the real CLI serves the protected-resource metadata when web.mcp.enabled", async () => {
    db = await freshMcpDb(DB ?? "");
    const port = await freePort();
    const publicUrl = `http://127.0.0.1:${port}`;
    const config = join(dir, "web.yaml");
    await writeFile(config, `${BASE}\n${WEB(publicUrl, MCP_ON)}`);
    let child: ChildProcess | null = null;
    let err = "";
    try {
      child = spawn(process.execPath, ["src/cli.ts", "web"], {
        cwd: ENGINE,
        env: { PATH: process.env.PATH ?? "", HIGHWATER_CONFIG: config, PORT: String(port), TEST_WEB_DB: db.urls.ro, MCP_DATABASE_URL: db.urls.mcp, ...ENV },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const c = child;
      c.stderr?.on("data", (b: Buffer) => (err += b.toString()));
      const logs: Record<string, unknown>[] = [];
      await new Promise<void>((resolve, reject) => {
        let buf = "";
        const t = setTimeout(() => reject(new Error(`web did not start in 15 s: ${err}`)), 15_000);
        c.stdout?.on("data", (b: Buffer) => {
          buf += b.toString();
          for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            try {
              const m = JSON.parse(line) as Record<string, unknown>;
              logs.push(m);
              if (m.event === "web_listening") {
                clearTimeout(t);
                resolve();
              }
            } catch {
              // not a log line
            }
          }
        });
        c.on("exit", (code) => {
          clearTimeout(t);
          reject(new Error(`web exited ${code}: ${err}`));
        });
      });
      const r = await fetch(`${publicUrl}/.well-known/oauth-protected-resource`, { redirect: "manual" });
      const body = await r.text();
      assert.equal(r.status, 200, `metadata status (mcp_disabled: ${JSON.stringify(logs.find((l) => l.event === "mcp_disabled") ?? null)})`);
      assert.equal((JSON.parse(body) as { resource?: string }).resource, `${publicUrl}/mcp`);
      assert.equal(logs.find((l) => l.event === "web_listening")?.mcp, true);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const c = child;
        const exited = new Promise<void>((resolve) => c.once("exit", () => resolve()));
        c.kill("SIGTERM");
        const killed = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000).unref())]);
        if (!killed) {
          c.kill("SIGKILL");
          await exited;
        }
      }
    }
  });

  test("collect: main runs MCP housekeeping after the hourly collect, so a queued action request is done", async () => {
    db ??= await freshMcpDb(DB ?? "");
    const now = new Date();
    const config = join(dir, "collect.yaml");
    const yaml = `${BASE}\n${WEB("https://hw.example.com", MCP_ON)}`;
    parseConfig(yaml); // the config is valid on its own
    await writeFile(config, yaml);
    await db.owner.query("insert into mcp_client (client_id, name, redirect_uris, created_at) values ('cli-test-client', 'Test bot', '{}', $1)", [now]);
    const g = await db.owner.query<{ id: string }>(
      `insert into mcp_grant (client_id, person, domain, scopes, resource, created_at, expires_at, last_used_at)
       values ('cli-test-client', 'alex@example.com', 'example.com', '{highwater:read,highwater:operate}', 'https://hw.example.com/mcp', $1, $2, $1) returning id`,
      [now, new Date(now.getTime() + 86_400_000)],
    );
    // A good read before this run, so a collect with nothing due is a good collect (and the request ends done).
    await db.owner.query("insert into collector_run (connector, started_at, finished_at, ok) values ('ci', $1, $1, true)", [new Date(now.getTime() - 3_600_000)]);
    const q = await db.owner.query<{ id: string }>("insert into mcp_action_request (at, grant_id, action, connector, state) values ($1, $2, 'collect', null, 'queued') returning id", [now, g.rows[0].id]);
    await main(["collect"], { HIGHWATER_CONFIG: config, TEST_WEB_DB: db.urls.owner, MCP_DATABASE_URL: db.urls.mcp, ...ENV }, now);
    const r = await db.owner.query<{ state: string }>("select state from mcp_action_request where id = $1", [q.rows[0].id]);
    assert.equal(r.rows[0].state, "done");
  });

  /**
   * The housekeeping collect (for a queued request) never inherits --refetch-from / --backfill-from: re-reading closed
   * history is paid and only for the run a person started. A Ramp source whose base URL is refused fails at its read,
   * after fetch_planned, so no vendor is called and each run's plan is visible.
   */
  const RAMP = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles, currency: USD }
connectors:
  ramp-cards:
    type: ramp
    auth: { client_id_env: TEST_RAMP_ID, client_secret_env: TEST_RAMP_SECRET, base_url_env: TEST_RAMP_BASE }
storage: { database_url_env: TEST_WEB_DB }
`;
  const RAMP_ENV = { TEST_RAMP_ID: "client-id-example-value", TEST_RAMP_SECRET: "secret-example-value", TEST_RAMP_BASE: "https://refused.example.invalid" };

  async function collectPlans(argv: string[], file: string): Promise<{ mode: unknown; from: unknown }[]> {
    await db?.close();
    db = await freshMcpDb(DB ?? "");
    const now = new Date();
    const config = join(dir, file);
    await writeFile(config, `${RAMP}\n${WEB("https://hw.example.com", MCP_ON)}`);
    await db.owner.query("insert into mcp_client (client_id, name, redirect_uris, created_at) values ('cli-test-client', 'Test bot', '{}', $1)", [now]);
    const g = await db.owner.query<{ id: string }>(
      `insert into mcp_grant (client_id, person, domain, scopes, resource, created_at, expires_at, last_used_at)
       values ('cli-test-client', 'alex@example.com', 'example.com', '{highwater:read,highwater:operate}', 'https://hw.example.com/mcp', $1, $2, $1) returning id`,
      [now, new Date(now.getTime() + 86_400_000)],
    );
    await db.owner.query("insert into mcp_action_request (at, grant_id, action, connector, state) values ($1, $2, 'collect', 'ramp-cards', 'queued')", [now, g.rows[0].id]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    try {
      await main(argv, { HIGHWATER_CONFIG: config, TEST_WEB_DB: db.urls.owner, MCP_DATABASE_URL: db.urls.mcp, ...ENV, ...RAMP_ENV }, now);
    } finally {
      console.log = log;
    }
    const plans = lines
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { event?: string; connector?: string; mode?: unknown; ranges?: { from?: unknown }[] })
      .filter((l) => l.event === "fetch_planned" && l.connector === "ramp-cards")
      .map((l) => ({ mode: l.mode, from: l.ranges?.[0]?.from }));
    assert.equal(plans.length, 2, `the hourly collect and the housekeeping collect each plan one read: ${JSON.stringify(plans)}`);
    return plans;
  }

  test("collect --refetch-from: the housekeeping collect for a queued request does not refetch", async () => {
    const [first, second] = await collectPlans(["collect", "--only", "ramp-cards", "--refetch-from", "2026-01-01"], "refetch.yaml");
    assert.deepEqual(first, { mode: "refetch", from: "2026-01-01" });
    assert.notEqual(second.mode, "refetch");
    assert.notEqual(second.from, "2026-01-01");
  });

  test("collect --backfill-from: the housekeeping collect for a queued request does not backfill from it", async () => {
    const [first, second] = await collectPlans(["collect", "--backfill-from", "2026-12-10"], "backfill.yaml");
    assert.deepEqual(first, { mode: "initial", from: "2026-12-10" });
    assert.notEqual(second.from, "2026-12-10");
  });
});
