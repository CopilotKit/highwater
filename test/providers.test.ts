import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { platformLimits, type Config } from "../src/ai-config.ts";
import { collectOpenAI } from "../src/connectors/openai/monitor.ts";
import { collectOpenRouter, estimate7d } from "../src/connectors/openrouter/monitor.ts";
import { ApiError } from "../src/http.ts";
import { evaluate } from "../src/levels.ts";
import { MemoryState } from "../src/state.ts";
import { Level, type FetchLike } from "../src/types.ts";
import { NOW, fakeFetch, fixtureConfig, keysFrom } from "./helpers.ts";

const near = (a: number | null, b: number, eps = 0.01) => assert.ok(a != null && Math.abs(a - b) < eps, `${a} != ${b}`);

describe("OpenRouter", () => {
  it("maps keys and the credit balance", async () => {
    const f = fakeFetch();
    const r = await collectOpenRouter({ fetchImpl: f.fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
    const byName = Object.fromEntries(r.watches.map((w) => [w.name, w]));
    const k = byName["robin-learning-rescore"];
    assert.equal(k.limitUsd, 500);
    assert.equal(k.remainingUsd, 40);
    assert.equal(k.spend24hUsd, 110); // usage_daily: no snapshot yet
    near(k.spend7dUsd, estimate7d({ usage_weekly: 300, usage_monthly: 460 }, NOW)!);
    assert.equal(k.resetAt?.toISOString(), "2027-01-01T00:00:00.000Z");
    assert.equal(k.owner, "Robin"); // name prefix "robin-" matches a person
    assert.equal(k.ownerPersonId, "robin");
    assert.equal(byName["eval-harness"].team, "platform"); // owners.yaml keys entry
    assert.equal(byName["docs-bot"].limitUsd, null);
    assert.equal(byName["docs-bot"].owner, null); // no owner signal: unowned
    const bal = byName["OpenRouter credit balance"];
    assert.equal(bal.kind, "balance");
    assert.equal(bal.remainingUsd, 108);
    assert.equal(r.snapshots.length, 5);
  });

  it("uses the snapshot from 24 h ago for a true rolling 24 h spend", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#or_hash_rescore", "2026-12-08T17:00:00.000Z", { usageUsd: 4300, at: "2026-12-08T17:05:00Z" });
    const r = await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    assert.equal(r.watches.find((w) => w.ref === "or_hash_rescore")!.spend24hUsd, 160);
  });

  it("falls back to usage_daily when the counter went down (key reset)", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#or_hash_rescore", "2026-12-08T17:00:00.000Z", { usageUsd: 99999, at: "2026-12-08T17:05:00Z" });
    const r = await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    assert.equal(r.watches.find((w) => w.ref === "or_hash_rescore")!.spend24hUsd, 110);
  });

  it("pages keys with offset to an empty page", async () => {
    const f = fakeFetch();
    await collectOpenRouter({ fetchImpl: f.fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
    // GET /keys has no page size or total (docs): the 5 keys, then an empty page at offset 5.
    assert.deepEqual(f.calls.filter((c) => c.includes("/keys")).map((c) => new URL(c).searchParams.get("offset")), ["0", "5"]);
  });

  it("O6: reads every page of keys when the server pages them smaller than 100", async () => {
    // 120 keys, served 50 at a time (the server picks the page size; the docs give none).
    const all = Array.from({ length: 120 }, (_, i) => ({ hash: `pk${String(i).padStart(3, "0")}`, name: `key-${i}`, label: null, disabled: false, limit: null, limit_remaining: null, limit_reset: null, usage: 1, usage_daily: 0, usage_weekly: 0, usage_monthly: 0, created_at: "2026-11-01T00:00:00Z", updated_at: null }));
    const offsets: string[] = [];
    const paged: FetchLike = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/credits")) return { ok: true, status: 200, json: async () => ({ data: { total_credits: 100, total_usage: 10 } }) };
      const at = Number(u.searchParams.get("offset") ?? 0);
      offsets.push(String(at));
      return { ok: true, status: 200, json: async () => ({ data: all.slice(at, at + 50) }) };
    };
    const r = await collectOpenRouter({ fetchImpl: paged, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
    assert.equal(r.watches.filter((w) => w.kind === "key").length, 120);
    assert.deepEqual(offsets, ["0", "50", "100", "120"]);
  });

  it("scales week-to-date usage to 7 days, or month-to-date while the week holds less than a day", () => {
    // Wed 17:05 UTC = 2.71 days into the week
    near(estimate7d({ usage_weekly: 70, usage_monthly: 999 }, NOW), (70 / (65.0833333 / 24)) * 7);
    // Mon 2026-12-07 03:00 UTC: 0.125 days into the week, 6.125 days into the month.
    near(estimate7d({ usage_weekly: 10, usage_monthly: 61.25 }, new Date("2026-12-07T03:00:00Z")), 70);
    // Mon 2027-02-01 03:00 UTC: neither window holds a full day.
    assert.equal(estimate7d({ usage_weekly: 10, usage_monthly: 1 }, new Date("2027-02-01T03:00:00Z")), null);
  });
});

/** The openai collector's inputs, resolved from the config the way run.ts does (ai-config platformLimits). */
const openaiDeps = (c: Config) => ({ owners: c.owners, limits: platformLimits(c.limits, "openai") });

describe("OpenAI", () => {
  it("maps keys, spend limits, project and org limits, and the balance estimate", async () => {
    const f = fakeFetch();
    const r = await collectOpenAI({ fetchImpl: f.fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()) });
    const byId = Object.fromEntries(r.watches.map((w) => [w.id, w]));
    const frac = 17.0833333 / 24;

    const k = byId["openai#key#key_rescore"];
    assert.equal(k.limitUsd, 1500);
    near(k.remainingUsd, 470);
    near(k.spend24hUsd, 90 + 800 * (1 - frac));
    assert.equal(k.enforced, true);
    assert.equal(k.owner, "Robin"); // owner email matched to a person
    assert.equal(k.resetLabel, "monthly");

    assert.equal(byId["openai#key#key_ci"].owner, "service account in Platform");
    assert.equal(byId["openai#key#key_ci"].limitUsd, null);
    assert.equal(byId["openai#key#key_alex"].owner, "Alex");

    near(byId["openai#project_limit#proj_learning"].remainingUsd, 1470);
    near(byId["openai#org_limit#org"].remainingUsd, 5000 - 1351.9);
    near(byId["openai#balance#account"].remainingUsd, 2000 - 1351.9);
    assert.equal(byId["openai#balance#account"].source, "config");
  });

  it("reads the org and project hard spend limits from the Admin API, with no org_limit or project_limits in the config", async () => {
    const f = fakeFetch();
    const r = await collectOpenAI({ fetchImpl: f.fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()) });
    const byId = Object.fromEntries(r.watches.map((w) => [w.id, w]));
    const org = byId["openai#org_limit#org"];
    assert.ok(org, "org_limit watch from GET /organization/spend_limit");
    assert.equal(org.limitUsd, 5000);
    assert.equal(org.source, "api");
    assert.equal(org.enforced, true);
    const proj = byId["openai#project_limit#proj_learning"];
    assert.ok(proj, "project_limit watch from GET /organization/projects/proj_learning/spend_limit");
    assert.equal(proj.limitUsd, 2500);
    assert.equal(proj.name, "Project budget: Learning");
    assert.equal(proj.source, "api");
    // proj_platform answers 404 (no limit set): no watch, and the read still succeeds.
    assert.equal(byId["openai#project_limit#proj_platform"], undefined);
    // Archived projects are not asked.
    assert.ok(!f.calls.some((c) => c.includes("/projects/proj_old/spend_limit")));
  });

  it("a project limit of 0 adds no watch; an org limit the key may not read (403) is logged and the key watches still come", async () => {
    const logged: Record<string, unknown>[] = [];
    const base = fakeFetch();
    const zero: FetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/v1/organization/spend_limit") return { ok: false, status: 403, json: async () => ({ error: { message: "insufficient permissions" } }) };
      if (u.pathname.endsWith("/spend_limit")) return { ok: true, status: 200, json: async () => ({ object: "project.spend_limit", threshold_amount: 0, currency: "USD", interval: "month", enforcement: { status: "inactive" } }) };
      return base.fetch(url, init);
    };
    const r = await collectOpenAI({ fetchImpl: zero, apiKey: "test", now: NOW, log: (e) => logged.push(e), ...openaiDeps(fixtureConfig()) });
    assert.ok(!r.watches.some((w) => w.kind === "org_limit" || w.kind === "project_limit"));
    assert.ok(r.watches.some((w) => w.id === "openai#key#key_rescore"));
    const unreadable = logged.find((e) => e.event === "openai_spend_limit_unreadable");
    assert.ok(unreadable, JSON.stringify(logged));
    assert.equal(unreadable.status, 403);
    assert.equal(unreadable.scope, "organization");
  });

  it("skips archived projects and follows cost pages", async () => {
    const f = fakeFetch();
    await collectOpenAI({ fetchImpl: f.fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()) });
    assert.ok(!f.calls.some((c) => c.includes("proj_old")));
    const costCalls = f.calls.filter((c) => c.includes("/costs"));
    assert.equal(costCalls.length, 2);
    const q = new URL(costCalls[0]).searchParams;
    assert.deepEqual(q.getAll("group_by"), ["api_key_id", "project_id"]);
    assert.equal(q.get("bucket_width"), "1d");
    assert.equal(q.get("start_time"), String(Date.UTC(2026, 11, 1) / 1000));
  });
});

describe("AI provider fixes (CR round 1)", () => {
  type Logged = Record<string, unknown>;
  const orFetch = (keys: unknown, credits: unknown = { data: { total_credits: 100, total_usage: 10 } }): FetchLike => async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith("/credits") ? credits : keysFrom(u, keys);
    return { ok: true, status: 200, json: async () => body };
  };
  const key = (over: Record<string, unknown>) => ({ hash: "h1", name: "steady", label: null, disabled: false, limit: null, limit_remaining: null, limit_reset: null, usage: 1000, usage_daily: 0, usage_weekly: 0, usage_monthly: 0, created_at: "2026-11-01T00:00:00Z", updated_at: null, ...over });

  it("E25: early Monday UTC a steady key is not a spike (7 day figure near 7 x daily)", async () => {
    const mon = new Date("2026-12-14T03:00:00Z"); // Monday 03:00 UTC, 13.125 days into the month
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#h1", "2026-12-13T03:00:00.000Z", { usageUsd: 990, at: "2026-12-13T03:00:00Z" });
    const k = key({ usage: 1000, usage_daily: 1.25, usage_weekly: 1.25, usage_monthly: 131.25 });
    const r = await collectOpenRouter({ fetchImpl: orFetch({ data: [k] }), apiKey: "test", now: mon, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.id === "openrouter#key#h1")!;
    assert.equal(w.spend24hUsd, 10);
    near(w.spend7dUsd, 70);
    assert.equal(evaluate(w, mon).level, Level.OK, JSON.stringify(evaluate(w, mon).reasons));
  });

  it("E15: the usage_daily fallback is noted when the counter went down too", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#or_hash_rescore", "2026-12-08T17:00:00.000Z", { usageUsd: 99999, at: "2026-12-08T17:05:00Z" });
    const r = await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.ref === "or_hash_rescore")!;
    assert.ok(w.notes.some((n) => n.includes("usage_daily")), JSON.stringify(w.notes));
  });

  describe("key owner from the key's creator (no config)", () => {
    // Shapes from GET /api/v1/keys (`creator_user_id`) and GET /api/v1/organization/members (docs: openrouter.ai/docs/api/api-reference).
    const creator = "user_2creator";
    const theKey = key({ hash: "a72c0ffee", name: "TheKey", label: "sk-or-v1-a72...xyz", limit: 1000, limit_remaining: 0, limit_reset: "monthly", created_at: "2026-12-01T19:47:00Z", creator_user_id: creator });
    const member = { id: creator, first_name: "Pat", last_name: "Evals", email: "p.evals@example.com", role: "org:member", external_id: null };
    const orgFetch = (members: { status: number; body: unknown }, calls: string[] = []): FetchLike => async (url) => {
      calls.push(url);
      const path = new URL(url).pathname;
      if (path.endsWith("/organization/members")) return { ok: members.status === 200, status: members.status, json: async () => members.body };
      const body = path.endsWith("/credits") ? { data: { total_credits: 100, total_usage: 10 } } : keysFrom(new URL(url), { data: [theKey, key({ hash: "h9", name: "personal" })] });
      return { ok: true, status: 200, json: async () => body };
    };

    it("names the org member who created the key", async () => {
      const calls: string[] = [];
      const r = await collectOpenRouter({ fetchImpl: orgFetch({ status: 200, body: { data: [member], total_count: 1 } }, calls), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
      assert.equal(r.watches.find((w) => w.name === "TheKey")!.owner, "Pat Evals");
      assert.equal(r.watches.find((w) => w.name === "personal")!.owner, null); // no creator: still unowned
      assert.equal(calls.filter((c) => c.includes("/organization/members")).length, 1);
    });

    it("matches the creator's email to a configured person for the Slack mention", async () => {
      const config = fixtureConfig();
      const robin = config.owners.people.robin;
      const r = await collectOpenRouter({ fetchImpl: orgFetch({ status: 200, body: { data: [{ ...member, email: robin.emails[0].toUpperCase() }], total_count: 1 } }), apiKey: "test", now: NOW, owners: config.owners, state: new MemoryState() });
      const w = r.watches.find((x) => x.name === "TheKey")!;
      assert.equal(w.owner, robin.name);
      assert.equal(w.ownerPersonId, "robin");
    });

    it("uses the email when the member has no name", async () => {
      const r = await collectOpenRouter({ fetchImpl: orgFetch({ status: 200, body: { data: [{ ...member, first_name: null, last_name: null }], total_count: 1 } }), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() });
      assert.equal(r.watches.find((w) => w.name === "TheKey")!.owner, "p.evals@example.com");
    });

    it("a members read that fails leaves the key unowned, logged, and the read goes on", async () => {
      const logs: Logged[] = [];
      const r = await collectOpenRouter({ fetchImpl: orgFetch({ status: 403, body: {} }), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState(), log: (m) => logs.push(m), sleep: async () => {} });
      assert.equal(r.watches.find((w) => w.name === "TheKey")!.owner, null);
      const l = logs.find((x) => x.event === "openrouter_members_unavailable")!;
      assert.ok(l, JSON.stringify(logs));
      assert.match(String(l.error), /HTTP 403/);
      assert.equal(l.reason, undefined);
      assert.equal(l.message, undefined); // an ApiError's message is the safe `error`; nothing else is added
    });

    /** A members endpoint served by `page(offset, limit)`, with the keys and credits as orgFetch serves them. */
    const pagedFetch = (page: (offset: number, limit: number) => unknown, calls: string[] = []): FetchLike => async (url) => {
      calls.push(url);
      const u = new URL(url);
      if (u.pathname.endsWith("/organization/members")) {
        const body = page(Number(u.searchParams.get("offset") ?? 0), Number(u.searchParams.get("limit") ?? 50));
        return { ok: true, status: 200, json: async () => body };
      }
      return orgFetch({ status: 200, body: {} })(url);
    };
    const run = (fetchImpl: FetchLike, owners = fixtureConfig().owners, logs: Logged[] = []) =>
      collectOpenRouter({ fetchImpl, apiKey: "test", now: NOW, owners, state: new MemoryState(), log: (m) => logs.push(m), sleep: async () => {} });
    const owned = (r: Awaited<ReturnType<typeof collectOpenRouter>>, name: string) => r.watches.find((w) => w.name === name)!;

    it("a member with non-string names or a numeric id does not fail the read", async () => {
      const r = await run(orgFetch({ status: 200, body: { data: [{ ...member, first_name: 123, last_name: { x: 1 } }], total_count: 1 } }));
      assert.equal(owned(r, "TheKey").owner, "p.evals@example.com"); // the names are unusable: the email names the creator
      const numeric = await run(pagedFetch(() => ({ data: [null, "junk", { ...member, id: 42 }], total_count: 3 })), undefined);
      assert.equal(owned(numeric, "TheKey").owner, null); // creator "user_2creator" is not member 42
      const keys = { data: [key({ hash: "n1", name: "numeric", creator_user_id: 42 })] };
      const byNumber: FetchLike = async (url) => {
        const path = new URL(url).pathname;
        const body = path.endsWith("/organization/members") ? { data: [{ ...member, id: 42 }], total_count: 1 } : path.endsWith("/credits") ? { data: { total_credits: 100, total_usage: 10 } } : keysFrom(new URL(url), keys);
        return { ok: true, status: 200, json: async () => body };
      };
      assert.equal(owned(await run(byNumber), "numeric").owner, "Pat Evals");
    });

    it("an unexpected error in the members read logs safeError fields, never the raw message as the reason", async () => {
      const logs: Logged[] = [];
      const leak = "https://internal.example/members?sig=abc123";
      const r = await run(pagedFetch(() => ({ total_count: 1, get data(): unknown { throw new Error(`proxy refused ${leak}`); } })), undefined, logs);
      assert.equal(owned(r, "TheKey").owner, null);
      const l = logs.find((x) => x.event === "openrouter_members_unavailable")!;
      assert.ok(l, JSON.stringify(logs));
      assert.equal(l.error, "Error"); // safeError: the class name only
      assert.equal(l.reason, undefined);
      assert.ok(!String(l.error).includes(leak));
    });

    it("pages members by what the server returned and its total_count, not by the page size asked for", async () => {
      const calls: string[] = [];
      const all = Array.from({ length: 120 }, (_, i) => ({ ...member, id: `u${i}`, first_name: `M${i}` }));
      // The server caps a page at 50, below the 100 asked for; the creator is on the third page.
      const keys = { data: [key({ hash: "late", name: "late", creator_user_id: "u110" })] };
      const late: FetchLike = async (url) => {
        const u = new URL(url);
        if (!u.pathname.endsWith("/organization/members")) return u.pathname.endsWith("/credits") ? { ok: true, status: 200, json: async () => ({ data: { total_credits: 100, total_usage: 10 } }) } : { ok: true, status: 200, json: async () => keysFrom(u, keys) };
        return pagedFetch((offset) => ({ data: all.slice(offset, offset + 50), total_count: all.length }), calls)(url);
      };
      assert.equal(owned(await run(late), "late").owner, "M110 Evals");
      assert.equal(calls.filter((c) => c.includes("/organization/members")).length, 3);
    });

    it("a member list shorter than total_count is logged as truncated", async () => {
      const logs: Logged[] = [];
      await run(pagedFetch((offset) => ({ data: offset === 0 ? [member] : [], total_count: 5 })), undefined, logs);
      const l = logs.find((x) => x.event === "openrouter_members_truncated")!;
      assert.ok(l, JSON.stringify(logs));
      assert.equal(l.members, 1);
      assert.equal(l.total_count, 5);
    });

    it("strips Slack control syntax and line breaks from key and member names", async () => {
      const keys = { data: [key({ hash: "esc1", name: "<!channel> key\nCRITICAL", creator_user_id: creator })] };
      const f: FetchLike = async (url) => {
        const path = new URL(url).pathname;
        const body = path.endsWith("/organization/members") ? { data: [{ ...member, first_name: "<!here>", last_name: "<@U123>" }], total_count: 1 } : path.endsWith("/credits") ? { data: { total_credits: 100, total_usage: 10 } } : keysFrom(new URL(url), keys);
        return { ok: true, status: 200, json: async () => body };
      };
      const w = (await run(f)).watches.find((x) => x.ref === "esc1")!;
      assert.equal(w.name, "!channel key CRITICAL");
      assert.equal(w.owner, "!here @U123");
    });

    it("logs keys whose creator could not be named, and why", async () => {
      const logs: Logged[] = [];
      await run(orgFetch({ status: 200, body: { data: [{ ...member, id: "someone_else" }], total_count: 1 } }), undefined, logs);
      const gone = logs.find((x) => x.event === "openrouter_key_owner_unresolved")!;
      assert.ok(gone, JSON.stringify(logs));
      assert.deepEqual([gone.keys, gone.reason, gone.refs], [1, "creator not in the member list", ["a72c0ffee"]]);
      const failed: Logged[] = [];
      await run(orgFetch({ status: 403, body: {} }), undefined, failed);
      assert.equal(failed.find((x) => x.event === "openrouter_key_owner_unresolved")?.reason, "member list unavailable");
      const named: Logged[] = [];
      await run(orgFetch({ status: 200, body: { data: [member], total_count: 1 } }), undefined, named);
      assert.equal(named.find((x) => x.event === "openrouter_key_owner_unresolved"), undefined);
    });

    // Attribution policy as it stands (an open decision): a config rule or a configured person beats the creator.
    it("a config rule for the key beats its creator", async () => {
      const owners = fixtureConfig().owners;
      owners.keys.push({ platform: "openrouter", keyId: "a72c0ffee", person: null, team: "platform", slackId: null });
      const w = owned(await run(orgFetch({ status: 200, body: { data: [member], total_count: 1 } }), owners), "TheKey");
      assert.equal(w.owner, "team platform");
    });

    it("a person named by the key name prefix beats its creator", async () => {
      const keys = { data: [key({ hash: "rb1", name: "robin-batch", creator_user_id: creator })] };
      const f: FetchLike = async (url) => {
        const path = new URL(url).pathname;
        const body = path.endsWith("/organization/members") ? { data: [member], total_count: 1 } : path.endsWith("/credits") ? { data: { total_credits: 100, total_usage: 10 } } : keysFrom(new URL(url), keys);
        return { ok: true, status: 200, json: async () => body };
      };
      const w = owned(await run(f), "robin-batch");
      assert.equal(w.owner, "Robin");
      assert.equal(w.ownerPersonId, "robin");
    });

    it("makes no members call when no key has a creator", async () => {
      const calls: string[] = [];
      const noCreator: FetchLike = async (url) => {
        calls.push(url);
        const path = new URL(url).pathname;
        const body = path.endsWith("/credits") ? { data: { total_credits: 100, total_usage: 10 } } : path.endsWith("/keys") ? keysFrom(new URL(url), { data: [key({ hash: "h9", name: "personal" })] }) : { data: [member], total_count: 1 };
        return { ok: true, status: 200, json: async () => body };
      };
      await run(noCreator);
      assert.equal(calls.filter((c) => c.includes("/organization/members")).length, 0);
    });
  });

  it("E21: an unexpected OpenRouter response shape fails the read", async () => {
    await assert.rejects(collectOpenRouter({ fetchImpl: orFetch({}), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() }), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
    await assert.rejects(collectOpenRouter({ fetchImpl: orFetch({ data: [] }, { data: {} }), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState() }), (e: unknown) => e instanceof ApiError && /unexpected response shape/.test(e.message));
  });

  it("E6: a balance as_of older than the cost lookback is noted, not silently overstated", async () => {
    const config = fixtureConfig();
    config.limits.balances[0].asOf = new Date("2026-01-01T00:00:00Z");
    const r = await collectOpenAI({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, ...openaiDeps(config) });
    const bal = r.watches.find((w) => w.id === "openai#balance#account")!;
    assert.ok(bal.notes.some((n) => /not counted/.test(n)), JSON.stringify(bal.notes));
  });

  it("E35: openai_read and openrouter_read are logged with counts and ms", async () => {
    const logs: Logged[] = [];
    await collectOpenAI({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()), log: (m) => logs.push(m) });
    await collectOpenRouter({ fetchImpl: fakeFetch().fetch, apiKey: "test", now: NOW, owners: fixtureConfig().owners, state: new MemoryState(), log: (m) => logs.push(m) });
    const oa = logs.find((l) => l.event === "openai_read")!;
    assert.ok(oa, JSON.stringify(logs));
    assert.equal(oa.projects, 2);
    assert.equal(oa.cost_pages, 2);
    assert.equal(typeof oa.ms, "number");
    const or = logs.find((l) => l.event === "openrouter_read")!;
    assert.equal(or.keys, 5);
    assert.equal(typeof or.ms, "number");
  });
});

describe("OpenRouter: a new key has no history for a spike ratio (its 7 day figure is projected from week to date)", () => {
  // NOW is Wednesday 17:05 UTC, 2.7 days into the week: the week-to-date figure is scaled up by 7 / 2.7.
  const orFetch = (keys: unknown): FetchLike => async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith("/credits") ? { data: { total_credits: 10000, total_usage: 10 } } : keysFrom(u, keys);
    return { ok: true, status: 200, json: async () => body };
  };
  const key = (over: Record<string, unknown>) => ({ hash: "hnew", name: "fresh", label: null, disabled: false, limit: null, limit_remaining: null, limit_reset: null, usage: 0, usage_daily: 0, usage_weekly: 0, usage_monthly: 0, created_at: "2026-11-01T00:00:00Z", updated_at: null, ...over });
  const read = async (k: Record<string, unknown>, state = new MemoryState()) => {
    const r = await collectOpenRouter({ fetchImpl: orFetch({ data: [k] }), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.kind === "key")!;
    return { w, e: evaluate(w, NOW) };
  };
  const why = (e: ReturnType<typeof evaluate>) => e.reasons.map((r) => r.text).join("; ");

  it("no spike: a key made 12 h ago that spent $100, all of it today", async () => {
    const { w, e } = await read(key({ created_at: "2026-12-09T05:05:00Z", usage: 100, usage_daily: 100, usage_weekly: 100, usage_monthly: 100 }));
    assert.equal(w.spend24hUsd, 100);
    assert.equal(e.level, Level.OK, why(e));
    assert.ok(!e.reasons.some((r) => /7 day average/.test(r.text)), why(e));
  });

  it("no spike: a key made 30 h ago that spends a steady $100 a day", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#hnew", "2026-12-08T17:00:00.000Z", { usageUsd: 25, at: "2026-12-08T17:05:00Z" });
    const { w, e } = await read(key({ created_at: "2026-12-08T11:05:00Z", usage: 125, usage_daily: 71, usage_weekly: 125, usage_monthly: 125 }), state);
    assert.equal(w.spend24hUsd, 100);
    assert.equal(e.level, Level.OK, why(e));
  });

  it("still alerts on a real spike on an old key: $250 today after $40 earlier in the week", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#hnew", "2026-12-08T17:00:00.000Z", { usageUsd: 1000, at: "2026-12-08T17:05:00Z" });
    const { e } = await read(key({ usage: 1250, usage_daily: 200, usage_weekly: 290, usage_monthly: 400 }), state);
    assert.equal(e.level, Level.WARN, why(e));
    assert.ok(e.reasons.some((r) => /x the 7 day average/.test(r.text)), why(e));
  });

  it("a new key with its limit used up is still CRITICAL", async () => {
    const { e } = await read(key({ created_at: "2026-12-09T05:05:00Z", limit: 50, limit_remaining: 0, usage: 100, usage_daily: 100, usage_weekly: 100, usage_monthly: 100 }));
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.reasons.some((r) => r.text === "limit reached, requests are blocked"));
  });

  it("a new key keeps its real 7 day spend: made 40 h ago, $100 in its first 16 h, then disabled: no alert for spend from before", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#hnew", "2026-12-08T17:00:00.000Z", { usageUsd: 100, at: "2026-12-08T17:05:00Z" });
    const k = key({ created_at: "2026-12-08T01:05:00Z", disabled: true, usage: 100, usage_daily: 0, usage_weekly: 100, usage_monthly: 100 });
    const r = await collectOpenRouter({ fetchImpl: orFetch({ data: [k] }), apiKey: "test", now: NOW, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.kind === "key")!;
    const e = evaluate(w, NOW);
    assert.equal(w.spend24hUsd, 0);
    assert.ok((w.spend7dUsd ?? 0) > 0, `spend7d ${w.spend7dUsd}`);
    assert.ok((r.watches.find((x) => x.kind === "balance")!.spend7dUsd ?? 0) > 0, "the balance watch counts the key's 7 day spend");
    assert.equal(w.usageUsd, 100, "the usage counter, for spend after a disable (disabled-keys.ts)");
    assert.ok(!e.reasons.some((r) => /disabled/.test(r.text)), why(e));
  });

  it("a created_at a day in the future is not a new key: a real spike still alerts", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#hnew", "2026-12-08T17:00:00.000Z", { usageUsd: 1000, at: "2026-12-08T17:05:00Z" });
    const { e } = await read(key({ created_at: "2026-12-10T17:05:00Z", usage: 1250, usage_daily: 200, usage_weekly: 290, usage_monthly: 400 }), state);
    assert.equal(e.level, Level.WARN, why(e));
    assert.ok(e.reasons.some((r) => /x the 7 day average/.test(r.text)), why(e));
  });

  it("a created_at a few minutes in the future (clock skew) is still a new key: no spike", async () => {
    const { e } = await read(key({ created_at: "2026-12-09T17:08:00Z", usage: 100, usage_daily: 100, usage_weekly: 100, usage_monthly: 100 }));
    assert.equal(e.level, Level.OK, why(e));
  });

  it("a key exactly 48 h old is not new: a real spike alerts", async () => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#hnew", "2026-12-08T17:00:00.000Z", { usageUsd: 1000, at: "2026-12-08T17:05:00Z" });
    const { e } = await read(key({ created_at: "2026-12-07T17:05:00Z", usage: 1250, usage_daily: 200, usage_weekly: 290, usage_monthly: 400 }), state);
    assert.equal(e.level, Level.WARN, why(e));
    assert.ok(e.reasons.some((r) => /x the 7 day average/.test(r.text)), why(e));
  });
});

describe("Every key source: a key under 48 h old has too little history for a spike ratio (one shared rule in evaluate)", () => {
  // The example: a key made 30 h ago spends $50 in its first 6 h and $100 in the last 24 h. Spend before the last 24 h
  // is > 0, so the history check passes; the 7 day daily average is ~$21, so the ratio is ~4.5x and ~$75 over the floor.
  const why = (e: ReturnType<typeof evaluate>) => e.reasons.map((r) => r.text).join("; ");
  const ratio = (e: ReturnType<typeof evaluate>) => e.reasons.some((r) => /x the 7 day average/.test(r.text));

  // OpenAI: one project with one key, and daily cost buckets for that key. NOW is Wed 2026-12-09 17:05 UTC.
  const oaFetch = (key: Record<string, unknown>, days: Record<string, number>): FetchLike => async (url) => {
    const u = new URL(url);
    let body: unknown = { object: "list", data: [], has_more: false };
    if (u.pathname === "/v1/organization/projects") body = { object: "list", data: [{ id: "proj_x", object: "organization.project", name: "Sandbox", archived_at: null, status: "active" }], has_more: false };
    else if (u.pathname === "/v1/organization/projects/proj_x/api_keys") body = { object: "list", data: [key], has_more: false };
    else if (u.pathname === "/v1/organization/costs") {
      body = {
        object: "page",
        data: Object.entries(days).map(([day, usd]) => {
          const start = Date.parse(`${day}T00:00:00Z`) / 1000;
          return { object: "bucket", start_time: start, end_time: start + 86400, results: [{ object: "organization.costs.result", amount: { value: usd, currency: "usd" }, line_item: null, project_id: "proj_x", api_key_id: key.id }] };
        }),
        has_more: false,
        next_page: null,
      };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  const oaKey = (over: Record<string, unknown>) => ({ object: "organization.project.api_key", id: "key_young", name: "young-key", redacted_value: "sk-...", created_at: Date.parse("2026-11-01T00:00:00Z") / 1000, owner: { type: "service_account", service_account: { id: "svc_x", name: "svc" } }, spend_limit: null, ...over });
  const oaRead = async (k: Record<string, unknown>, days: Record<string, number>) => {
    const r = await collectOpenAI({ fetchImpl: oaFetch(k, days), apiKey: "test", now: NOW, ...openaiDeps(fixtureConfig()) });
    const w = r.watches.find((x) => x.id === "openai#key#key_young")!;
    return { w, e: evaluate(w, NOW) };
  };
  // Made Tue 11:05 UTC (30 h before NOW): $50 Tue 11:05-17:05, then $100 evenly over the last 24 h ($28.82 of it on Tue).
  const youngDays = { "2026-12-08": 78.82, "2026-12-09": 71.18 };
  const thirtyHoursAgo = Date.parse("2026-12-08T11:05:00Z") / 1000;

  it("OpenAI: no spike for a key made 30 h ago ($50 in its first 6 h, $100 in the last 24 h)", async () => {
    const { w, e } = await oaRead(oaKey({ created_at: thirtyHoursAgo }), youngDays);
    near(w.spend7dUsd, 150);
    near(w.spend24hUsd, 93.9, 0.1);
    assert.equal(e.level, Level.OK, why(e));
    assert.ok(!ratio(e), why(e));
  });

  it("OpenAI: an old key with a real spike still alerts ($10 a day, then $150 today)", async () => {
    const { e } = await oaRead(oaKey({}), { "2026-12-03": 10, "2026-12-04": 10, "2026-12-05": 10, "2026-12-06": 10, "2026-12-07": 10, "2026-12-08": 10, "2026-12-09": 150 });
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(ratio(e), why(e));
  });

  it("OpenAI: a key with no created_at has no age signal and keeps the history check (the same spend alerts)", async () => {
    const { e } = await oaRead(oaKey({ created_at: undefined }), youngDays);
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(ratio(e), why(e));
  });

  it("OpenAI: a young key over its enforced spend limit is still CRITICAL", async () => {
    const { e } = await oaRead(oaKey({ created_at: thirtyHoursAgo, spend_limit: { threshold_amount: 5000, interval: "month", enforcement: { status: "enforcing" } } }), youngDays);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.reasons.some((r) => r.text === "limit reached, requests are blocked"), why(e));
    assert.ok(!ratio(e), why(e));
  });

  // OpenRouter: Sun 2026-12-13 17:05 UTC, 6.7 days into the week, so the week to date is close to a real 7 days.
  const SUN = new Date("2026-12-13T17:05:00Z");
  const orFetch = (keys: unknown): FetchLike => async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith("/credits") ? { data: { total_credits: 10000, total_usage: 10 } } : keysFrom(u, keys);
    return { ok: true, status: 200, json: async () => body };
  };
  const orRead = async (over: Record<string, unknown>) => {
    const state = new MemoryState();
    await state.putSnapshot("openrouter#key#hyoung", "2026-12-12T17:00:00.000Z", { usageUsd: 50, at: "2026-12-12T17:05:00Z" });
    const k = { hash: "hyoung", name: "young", label: null, disabled: false, limit: null, limit_remaining: null, limit_reset: null, usage: 150, usage_daily: 70, usage_weekly: 150, usage_monthly: 150, created_at: "2026-12-12T11:05:00Z", updated_at: null, ...over };
    const r = await collectOpenRouter({ fetchImpl: orFetch({ data: [k] }), apiKey: "test", now: SUN, owners: fixtureConfig().owners, state });
    const w = r.watches.find((x) => x.kind === "key")!;
    return { w, e: evaluate(w, SUN) };
  };

  it("OpenRouter: no spike for a key made 30 h ago ($50 in its first 6 h, $100 in the last 24 h)", async () => {
    const { w, e } = await orRead({});
    assert.equal(w.spend24hUsd, 100);
    assert.equal(e.level, Level.OK, why(e));
    assert.ok(!ratio(e), why(e));
  });

  it("OpenRouter: the same spend on an old key is a spike", async () => {
    const { e } = await orRead({ created_at: "2026-11-01T00:00:00Z" });
    assert.equal(e.level, Level.URGENT, why(e));
    assert.ok(ratio(e), why(e));
  });

  it("OpenRouter: a young disabled key still spending after it was first seen disabled is still CRITICAL", async () => {
    const { w } = await orRead({ disabled: true });
    // As the runner sets it (disabled-keys.ts): first seen disabled 3 h ago with the counter at $140; it is $150 now.
    const e = evaluate({ ...w, disabledAt: new Date(SUN.getTime() - 3 * 3_600_000), disabledAtFrom: "first_seen", usageAtDisabledUsd: 140 }, SUN);
    assert.equal(e.level, Level.CRITICAL, why(e));
    assert.ok(e.reasons.some((r) => r.text === "key is disabled but spent $10.00 since it was first seen disabled 3.0 h ago"), why(e));
  });
});
