import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COLUMNS, MemoryHistoryStore, NotionHttpStore, toProperties, toRow, writeHistory } from "../src/history.ts";
import { NotionError, NotionHttp } from "../src/notion-http.ts";
import { evaluate } from "../src/levels.ts";
import type { FetchLike } from "../src/types.ts";
import { NOW, fixture, watch } from "./helpers.ts";

const TOKEN = "placeholder-notion-SECRET-4"; // gitleaks:allow (synthetic)

/** The request body fields these tests read. */
interface NotionBody {
  filter?: unknown;
  parent?: unknown;
}

describe("toRow", () => {
  it("builds a row with a date+watch Row ID, rounded numbers and the level", () => {
    const e = evaluate(watch({ id: "openai#key#key_1", ref: "key_1", platform: "openai", name: "rescore", owner: "Robin", team: "learning", project: "Learning", limitUsd: 1500, remainingUsd: 470.004, spend24hUsd: 320.5555, spend7dUsd: 995.76 }), NOW);
    const r = toRow(e, "2026-12-09");
    assert.equal(r.rowId, "2026-12-09|openai#key#key_1");
    assert.equal(r.owner, "Robin");
    assert.equal(r.project, "Learning");
    assert.equal(r.spend24hUsd, 320.56);
    assert.equal(r.remainingUsd, 470);
    assert.equal(r.limitSource, "api");
    assert.equal(r.level, "URGENT");
    assert.equal(r.hoursLeft, 35.2);
  });
  it("labels unowned keys and account-wide items", () => {
    assert.equal(toRow(evaluate(watch(), NOW), "d").owner, "unowned");
    const bal = toRow(evaluate(watch({ kind: "balance", remainingUsd: 500, source: "config" }), NOW), "d");
    assert.equal(bal.owner, "account");
    assert.equal(bal.limitSource, "config");
  });
});

describe("toProperties", () => {
  it("uses the documented column names and Notion property shapes", () => {
    const p = toProperties(toRow(evaluate(watch({ owner: "a, b", limitUsd: 10, remainingUsd: 5 }), NOW), "2026-12-09"));
    assert.deepEqual(Object.keys(p).sort(), Object.values(COLUMNS).sort());
    assert.deepEqual(p[COLUMNS.date], { date: { start: "2026-12-09" } });
    assert.deepEqual(p[COLUMNS.owner], { select: { name: "a  b" } }); // no commas in select names
    assert.deepEqual(p[COLUMNS.spend24h], { number: null });
    assert.deepEqual(p[COLUMNS.keyName], { title: [{ type: "text", text: { content: "test-key" } }] });
  });
});

describe("writeHistory", () => {
  it("is idempotent per date + key: a re-run updates, a new day creates", async () => {
    const store = new MemoryHistoryStore();
    const evals = [evaluate(watch({ id: "a" }), NOW), evaluate(watch({ id: "b" }), NOW)];
    assert.deepEqual(await writeHistory(store, evals, "2026-12-09"), { created: 2, updated: 0 });
    assert.deepEqual(await writeHistory(store, evals, "2026-12-09"), { created: 0, updated: 2 });
    assert.equal(store.rows.size, 2);
    assert.deepEqual(await writeHistory(store, evals, "2026-12-10"), { created: 2, updated: 0 });
    assert.equal(store.rows.size, 4);
  });
});

describe("NotionHttpStore", () => {
  function fake(responses: { status: number; body?: unknown; retryAfter?: string }[]) {
    const calls: { url: string; method?: string; headers?: Record<string, string>; body?: NotionBody }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body ? (JSON.parse(init.body) as NotionBody) : undefined });
      const r = responses.shift() ?? { status: 200, body: {} };
      return { ok: r.status < 300, status: r.status, headers: { get: (n: string) => (n === "retry-after" ? r.retryAfter ?? null : null) }, json: async () => r.body };
    };
    const sleeps: number[] = [];
    const store = new NotionHttpStore({ api: new NotionHttp(TOKEN, fetchImpl, async (ms: number) => void sleeps.push(ms), undefined, 0), databaseId: "db_123" });
    return { store, calls, sleeps };
  }

  it("finds a row by Row ID with a database query", async () => {
    const { store, calls } = fake([{ status: 200, body: fixture("notion-query-hit.json") }]);
    assert.equal(await store.find("2026-12-09|x"), "page_abc");
    assert.equal(calls[0].url, "https://api.notion.com/v1/databases/db_123/query");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body?.filter, { property: "Row ID", rich_text: { equals: "2026-12-09|x" } });
    assert.equal(calls[0].headers?.["Notion-Version"], "2022-06-28");
  });

  it("returns null when no row matches", async () => {
    const { store } = fake([{ status: 200, body: fixture("notion-query-miss.json") }]);
    assert.equal(await store.find("nope"), null);
  });

  it("creates in the database and updates by page id", async () => {
    const { store, calls } = fake([{ status: 200 }, { status: 200 }]);
    const row = toRow(evaluate(watch(), NOW), "2026-12-09");
    await store.create(row);
    await store.update("page_abc", row);
    assert.deepEqual(calls[0].body?.parent, { database_id: "db_123" });
    assert.equal(calls[1].url, "https://api.notion.com/v1/pages/page_abc");
    assert.equal(calls[1].method, "PATCH");
  });

  it("waits Retry-After on 429 and retries", async () => {
    const { store, calls, sleeps } = fake([{ status: 429, retryAfter: "2" }, { status: 200, body: fixture("notion-query-miss.json") }]);
    assert.equal(await store.find("x"), null);
    assert.equal(calls.length, 2);
    assert.ok(sleeps.includes(2000));
  });

  it("fails with the status only, never the token", async () => {
    const { store } = fake([{ status: 401, body: { message: "API token is invalid." } }]);
    await assert.rejects(store.find("x"), (e: unknown) => e instanceof NotionError && e.status === 401 && !e.message.includes("SECRET"));
  });
});
