/**
 * The `connector_experimental` notice for the experimental spend sources (Plaid, Ramp, Mercury), on a real collect:
 * one line per connector that is actually read. Not for a connector left out by `--only`, not for one that is not due,
 * not for one whose credentials are missing, and never twice (the CLI does not log it on top of the collector).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.ts";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

const DB_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const YAML = `version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
storage: { database_url_env: TEST_NOTICE_DB }
collect: { backfill_from: 2026-12-01 }
connectors:
  plaid-cards:
    type: plaid
    auth: { client_id_env: TEST_PLAID_ID, secret_env: TEST_PLAID_SECRET, environment_env: TEST_PLAID_ENV, access_tokens_env: TEST_PLAID_TOKENS }
  ramp-cards:
    type: ramp
    auth: { client_id_env: TEST_RAMP_ID, client_secret_env: TEST_RAMP_SECRET }
  mercury-cards:
    type: mercury
    auth: { token_env: TEST_MERCURY }
`;

const PLAID_ENV = { TEST_PLAID_ID: "client-id-example-value", TEST_PLAID_SECRET: "secret-example-value", TEST_PLAID_ENV: "sandbox", TEST_PLAID_TOKENS: "access-example-token-a" };

/** A Plaid that has linked one Item with no transactions yet. */
const emptyPlaid: FetchLike = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ accounts: [], added: [], modified: [], removed: [], next_cursor: "cursor-example-1", has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", request_id: "req-example-1" }),
});

/** Runs `highwater collect` and returns the connector_experimental lines it printed. */
async function cliNotices(argv: string[], env: Record<string, string>, now: Date, path: string): Promise<Record<string, unknown>[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await main(argv, { HIGHWATER_CONFIG: path, ...env }, now);
  } finally {
    console.log = log;
  }
  assert.ok(lines.some((l) => l.includes('"event":"run_start"')), lines.slice(0, 3).join("\n"));
  return lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "connector_experimental");
}

describe("connector_experimental on Postgres: once per experimental connector actually read", { skip: !DB_URL ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let dir: string;
  let path: string;
  before(async () => {
    refuseUnlessTestDatabase(DB_URL!);
    db = connect(DB_URL!);
    dir = await mkdtemp(join(tmpdir(), "highwater-notice-"));
    path = join(dir, "highwater.yaml");
    await writeFile(path, YAML);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => {
    await db?.end();
    await rm(dir, { recursive: true, force: true });
  });

  it("highwater collect with every experimental source's credentials missing logs no notice: none of them is read", async () => {
    const notices = await cliNotices(["collect"], { TEST_NOTICE_DB: DB_URL! }, new Date("2026-12-12T20:00:00Z"), path);
    assert.deepEqual(notices.map((n) => n.connector), []);
  });

  it("a Plaid read logs exactly one notice; a later highwater collect with Plaid not due logs none", async () => {
    const logs: Record<string, unknown>[] = [];
    const s = await collectOnce({ config: parseConfig(YAML), db, env: { TEST_NOTICE_DB: DB_URL!, ...PLAID_ENV }, now: new Date("2026-12-12T20:00:00Z"), fetchImpl: emptyPlaid, log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["plaid-cards"] });
    assert.equal(s.sources.find((x) => x.connector === "plaid-cards")?.state, "ok");
    assert.deepEqual(logs.filter((l) => l.event === "connector_experimental").map((n) => [n.connector, n.type]), [["plaid-cards", "plaid"]]);
    const later = await cliNotices(["collect", "--only", "plaid-cards"], { TEST_NOTICE_DB: DB_URL!, ...PLAID_ENV }, new Date("2026-12-12T20:10:00Z"), path);
    assert.deepEqual(later.map((n) => n.connector), [], "not due: Plaid is not read, so no notice");
  });
});
