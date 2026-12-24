import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { aiMonitorConfig } from "../src/ai-config.ts";
import { checkEnv, checkWebEnv, ConfigError, loadConfig, parseConfig, printable } from "../src/config/index.ts";
import { spendSourceCounts } from "../src/spend/series.ts";
import { KvState, type KvLike } from "../src/state.ts";
import { fixtureSpendConfig } from "./helpers.ts";

const EXAMPLE = join(dirname(fileURLToPath(import.meta.url)), "..", "config", "highwater.example.yaml");
const MIN = "version: 1\norg: { name: Example Co }\nconnectors:\n  gh: { type: github, orgs: [example-org], auth: { token_env: GH_TOKEN } }\n";
/** Shaped like a GitHub token, built at runtime so no token-shaped literal sits in the repo. */
const FAKE_TOKEN = ["gh", "p_", "x".repeat(36)].join("");

function issues(text: string): string[] {
  try {
    parseConfig(text);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.issues.map((i) => `${i.path}: ${i.message}`);
    throw e;
  }
}

describe("config", () => {
  it("accepts the shipped example and the minimal config, with defaults filled in", () => {
    const ex = parseConfig(readFileSync(EXAMPLE, "utf8"));
    assert.ok(ex.connectors.length > 0);
    const c = parseConfig(MIN);
    assert.equal(c.org.time_zone, "UTC");
    assert.equal(c.org.currency, "USD");
    assert.equal(c.checks.spike.factor, 2.5);
    assert.equal(c.checks.spike.floor_service, 250);
    assert.equal(c.alerts.live, false);
    assert.ok(c.categories.some((k) => k.id === "uncategorized"));
  });

  it("collect.backfill_from takes a date or max; neither it nor backfill_days set means max", () => {
    assert.deepEqual([parseConfig(MIN).collect.backfill_from, parseConfig(MIN).collect.backfill_days], [null, null]);
    assert.equal(parseConfig(`${MIN}collect: { backfill_from: max }\n`).collect.backfill_from, "max");
    assert.equal(parseConfig(`${MIN}collect: { backfill_from: 2025-11-01 }\n`).collect.backfill_from, "2025-11-01");
    assert.equal(parseConfig(`${MIN}collect: { backfill_days: 90 }\n`).collect.backfill_days, 90);
    assert.ok(issues(`${MIN}collect: { backfill_from: all }\n`).some((m) => m.startsWith("collect.backfill_from:")));
    assert.ok(issues(`${MIN}collect: { backfill_days: 0 }\n`).some((m) => m.startsWith("collect.backfill_days:")));
  });

  it("rejects unknown keys and reports every problem at once, with paths", () => {
    const found = issues("version: 1\norg: { name: X, timezone: UTC }\nconnectors:\n  gh: { type: gitlab }\nchecks: { spike: { factr: 3 } }\n");
    assert.ok(found.some((m) => m.startsWith("org.timezone: unknown key")), found.join("\n"));
    assert.ok(found.some((m) => m.startsWith('connectors.gh.type: unknown connector type "gitlab"')), found.join("\n"));
    assert.ok(found.some((m) => m.startsWith("checks.spike.factr: unknown key")), found.join("\n"));
  });

  it("rejects a raw secret where an env var name belongs", () => {
    const found = issues(MIN.replace("token_env: GH_TOKEN", `token_env: GH_TOKEN }, note: ${FAKE_TOKEN}, x: {`));
    assert.ok(found.some((m) => m.includes("looks like a secret")), found.join("\n"));
  });

  it("checks references: categories, people, channels, budgets", () => {
    const found = issues(`${MIN}services:\n  x: { category: nope, owner: ghost }\nalerts: { default_route: nowhere }\nbudgets:\n  - { scope: {}, monthly: 10 }\n`);
    assert.ok(found.some((m) => m.startsWith("services.x.category")));
    assert.ok(found.some((m) => m.startsWith("services.x.owner")));
    assert.ok(found.some((m) => m.startsWith("alerts.default_route")));
    assert.ok(found.some((m) => m.startsWith("budgets[0].scope")));
  });

  it("names missing env vars without ever putting values in the output", () => {
    const c = parseConfig(MIN);
    assert.deepEqual(checkEnv(c, {}).map((i) => i.message), ["env var DATABASE_URL is not set", "env vars not set: set GH_TOKEN"]);
    const p = JSON.stringify(printable(c, { GH_TOKEN: "placeholder-SECRET-9", DATABASE_URL: "postgres://u:pw@h/db" })); // gitleaks:allow trufflehog:ignore (synthetic)
    assert.ok(!p.includes("SECRET-9") && !p.includes("pw@"));
    assert.ok(p.includes("GH_TOKEN (set)"));
  });

  it("reports an enabled connector whose required credential env var is not set", () => {
    const c = parseConfig("version: 1\norg: { name: X }\nconnectors:\n  cards: { type: brex }\n");
    assert.ok(checkEnv(c, { DATABASE_URL: "x" }).some((i) => i.message === "env var BREX_TOKEN is not set"));
  });

  it("builds the AI key monitor view: limits from connectors, owners from contributor rules", () => {
    const a = aiMonitorConfig(fixtureSpendConfig());
    assert.equal(a.limits.balances[0].platform, "openai");
    assert.ok(!("projectLimits" in a.limits)); // project and org limits are read from the OpenAI API, not the config
    assert.deepEqual(a.owners.mentions.critical, ["alex", "sam"]);
    assert.equal(a.owners.keys.find((k) => k.keyId === "or_hash_ci")!.slackId, "U0CIOWNER");
    assert.equal(a.timeZone, "America/Los_Angeles");
  });
});

describe("web.mcp config", () => {
  const WEB = "web:\n  public_url: https://dash.example.com\n  auth:\n    allowed_domains: [example.com]\n";
  const ENV = { GH_TOKEN: "x", OIDC_CLIENT_ID: "id", OIDC_CLIENT_SECRET: "secret", WEB_SESSION_SECRET: "s".repeat(32) };
  const webMsgs = (text: string, env: Record<string, string | undefined>) => checkWebEnv(parseConfig(text), env).map((i) => `${i.path}: ${i.message}`);

  it("parses a web.mcp block with every default filled in, and is off without one", () => {
    const c = parseConfig(`${MIN}${WEB}  mcp: { enabled: true }\n`);
    assert.deepEqual(c.web.mcp, {
      enabled: true,
      token_minutes: 60,
      refresh_days: 7,
      grant_max_days: 7,
      idle_grant_days: 3,
      global_requests_per_minute: 600,
      ip_auth_failures_per_minute: 60,
      requests_per_minute: 60,
      max_rows: 500,
      admin_scope_grantable: false,
      redirect_hosts: [],
    });
    assert.equal(parseConfig(MIN).web.mcp.enabled, false);
    assert.deepEqual(parseConfig(`${MIN}${WEB}  mcp: { redirect_hosts: [claude.ai] }\n`).web.mcp.redirect_hosts, ["claude.ai"]);
  });

  it("refuses unknown keys, bad numbers and hosts that are not bare domains", () => {
    assert.ok(issues(`${MIN}${WEB}  mcp: { tokens: 3 }\n`).some((i) => i.startsWith("web.mcp.tokens: unknown key")));
    assert.ok(issues(`${MIN}${WEB}  mcp: { max_rows: 0 }\n`).some((i) => i.startsWith("web.mcp.max_rows")));
    assert.ok(issues(`${MIN}${WEB}  mcp: { redirect_hosts: ["https://claude.ai"] }\n`).some((i) => i.startsWith("web.mcp.redirect_hosts[0]")));
  });

  it("checkWebEnv: enabled needs web.auth and MCP_DATABASE_URL; off needs neither", () => {
    assert.deepEqual(webMsgs(`${MIN}${WEB}  mcp: { enabled: true }\n`, ENV), ["web.mcp.enabled: env var MCP_DATABASE_URL is not set"]);
    assert.deepEqual(webMsgs(`${MIN}${WEB}  mcp: { enabled: true }\n`, { ...ENV, MCP_DATABASE_URL: "postgres://mcp@db/x" }), []);
    assert.deepEqual(webMsgs(`${MIN}${WEB}`, ENV), []);
  });

  it("config check (loadConfig on a YAML file) refuses web.mcp.enabled without web.auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-cfg-"));
    try {
      const file = join(dir, "highwater.yaml");
      writeFileSync(file, `${MIN}web:\n  mcp: { enabled: true }\n`);
      await assert.rejects(loadConfig(file), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.path === "web.mcp.enabled" && /needs web\.auth/.test(i.message)));
      writeFileSync(file, `${MIN}web:\n  mcp: { enabled: false }\n`);
      assert.equal((await loadConfig(file)).web.mcp.enabled, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("printable shows the web.mcp block, with the env var's status only", () => {
    const p = printable(parseConfig(`${MIN}${WEB}  mcp: { enabled: true }\n`), { MCP_DATABASE_URL: "postgres://mcp:pw@db/x" }) as { web: { mcp: Record<string, unknown> } };
    assert.equal(p.web.mcp.enabled, true);
    assert.equal(p.web.mcp.database_url_env, "MCP_DATABASE_URL (set)");
    assert.ok(!JSON.stringify(p).includes("pw@db"));
  });
});

describe("state", () => {
  it("round-trips through a key-value store", async () => {
    const m = new Map<string, string>();
    const kv: KvLike = { get: async (pk, sk) => m.get(`${pk}|${sk}`) ?? null, put: async (pk, sk, d) => void m.set(`${pk}|${sk}`, d) };
    const s = new KvState(kv, () => new Date("2026-12-09T00:00:00Z"));
    await s.putFailures("openai", 2);
    assert.equal(await s.getFailures("openai"), 2);
  });
});

describe("config validation (CR round 1)", () => {
  const msgs = (text: string, env: Record<string, string | undefined>) => checkEnv(parseConfig(text), env).map((i) => `${i.path}: ${i.message}`);

  it("E2: HIGHWATER_LIVE=true makes the Slack webhooks required, as isLive does", () => {
    const text = `${MIN}alerts: { default_route: a }\noutputs: { slack: { channels: { a: { webhook_env: HOOK_A } } } }\n`;
    const env = { DATABASE_URL: "x", GH_TOKEN: "t" };
    assert.ok(!msgs(text, env).some((m) => m.includes("HOOK_A")));
    assert.ok(msgs(text, { ...env, HIGHWATER_LIVE: "true" }).includes("outputs.slack.channels.a.webhook_env: env var HOOK_A is not set"));
  });

  it("E3: any Notion output (history database, service pages) needs the Notion token when live", () => {
    for (const n of ["history_database_id: h1", "service_pages: { svc: p1 }", "alerts_database_id: a1"]) {
      const found = msgs(`${MIN}alerts: { live: true }\noutputs: { notion: { ${n} } }\n`, { DATABASE_URL: "x", GH_TOKEN: "t" });
      assert.ok(found.includes("outputs.notion.token_env: env var NOTION_TOKEN is not set"), `${n}: ${found.join("; ")}`);
    }
  });

  it("E4: an AI balance as_of must be a real date or ISO time", () => {
    const ai = (asOf: string) => issues(`version: 1\norg: { name: X }\nconnectors:\n  oa: { type: openai, limits: { balance: { amount: 5, as_of: "${asOf}" } } }\n`);
    assert.ok(ai("soon").some((m) => m.startsWith("connectors.oa.limits.balance.as_of")), ai("soon").join("\n"));
    assert.ok(ai("2026-02-30").some((m) => m.startsWith("connectors.oa.limits.balance.as_of")));
    assert.deepEqual(ai("2026-12-01"), []);
    assert.deepEqual(ai("2026-12-01T00:00:00Z"), []);
  });

  it("E5: at most one enabled AI connector of each type", () => {
    const two = (enabled: boolean) => issues(`version: 1\norg: { name: X }\nconnectors:\n  oa: { type: openai }\n  oa2: { type: openai, enabled: ${enabled} }\n`);
    assert.ok(two(true).some((m) => m.startsWith("connectors.oa2: ")), two(true).join("\n"));
    assert.deepEqual(two(false), []);
  });

  it("E8/E32: service ids that connectors, budgets and contributor rules name must be declared; budget kind/name only on contributor scopes", () => {
    const base = `${MIN.replace("auth: { token_env: GH_TOKEN }", "auth: { token_env: GH_TOKEN }, products: { actions: gh-actoins }")}services:\n  gh-actions: { category: ci }\n`;
    const found = issues(`${base}contributors:\n  - { match: { service: gh-acts }, set: { team: x } }\nbudgets:\n  - { scope: { service: typo }, monthly: 1 }\n  - { scope: { category: ci, kind: repo }, monthly: 1 }\n  - { scope: { connector: nope }, monthly: 1 }\n  - { scope: { service: gh-actions, kind: repo }, monthly: 1 }\n`);
    for (const p of ["connectors.gh.products.actions", "contributors[0].match.service", "budgets[0].scope.service", "budgets[1].scope", "budgets[2].scope.connector"]) {
      assert.ok(found.some((m) => m.startsWith(`${p}: `)), `${p} missing in:\n${found.join("\n")}`);
    }
    assert.ok(!found.some((m) => m.startsWith("budgets[3]")), found.join("\n"));
    const brex = issues(`version: 1\norg: { name: X }\nconnectors:\n  cards: { type: brex, merchants: [{ match: x, service: nope }], unmapped_service: nada }\n`);
    assert.ok(brex.some((m) => m.startsWith("connectors.cards.merchants[0].service")) && brex.some((m) => m.startsWith("connectors.cards.unmapped_service: unknown key")), brex.join("\n"));
    // Built-in defaults (github products) may stay undeclared: they land uncategorized.
    assert.deepEqual(issues("version: 1\norg: { name: X }\nconnectors:\n  cards: { type: brex }\n"), []);
  });

  it("E9: a bad regular expression fails config check", () => {
    const b = issues(`version: 1\norg: { name: X }\nconnectors:\n  cards: { type: brex, merchants: [{ match: "(", service: x }], exclude: [{ reason: r, card: "[" }, { reason: none }, { reason: m, mcc: ["58"] }] }\nservices:\n  x: {}\n`);
    assert.ok(b.some((m) => m.startsWith("connectors.cards.merchants[0].match")), b.join("\n"));
    for (const p of ["exclude[0].card", "exclude[1]: needs at least one", "exclude[2].mcc[0]"]) assert.ok(b.some((m) => m.startsWith(`connectors.cards.${p}`)), `${p} in ${b.join("\n")}`);
  });

it("a service a vendor connector books is counted from that connector, without a primary_connector line", () => {
  // LangSmith books its totals under its built-in service id; the card pays the same service. With no hand-set
  // primary_connector the card lines were added on top of the connector's (counted twice).
  const ls = (primary: string, enabled = "") => parseConfig(`version: 1\norg: { name: X }\nconnectors:\n  ls: { type: langsmith, auth: { api_key_env: LS_KEY }${enabled} }\n  cards: { type: brex, merchants: [{ match: langchain, service: langsmith }] }\nservices:\n  langsmith: { category: ai-tooling${primary} }\n`);
  assert.equal(ls("").services.find((s) => s.id === "langsmith")!.primary_connector, "ls");
  const counts = spendSourceCounts(ls(""), "cards", [{ service: "langsmith" }]);
  assert.deepEqual([counts.counted, counts.paymentOnly], [{}, { langsmith: 1 }]);
  // A primary_connector set by hand stays; a disabled vendor connector is not the spend source.
  assert.equal(ls(", primary_connector: cards").services.find((s) => s.id === "langsmith")!.primary_connector, "cards");
  assert.equal(ls("", ", enabled: false").services.find((s) => s.id === "langsmith")!.primary_connector, "cards");
  const two = (primary: string) => issues(`version: 1\norg: { name: X }\nconnectors:\n  gh: { type: github, orgs: [o], auth: { token_env: GH_TOKEN }, products: { actions: ci } }\n  cards: { type: brex, merchants: [{ match: github, service: ci }] }\nservices:\n  ci: { category: ci${primary} }\n`);
  assert.deepEqual(two(""), []);
  // Two vendor connectors on one service: which is its spend is a choice, so it must be named.
  const both = (primary: string) => issues(`version: 1\norg: { name: X }\nconnectors:\n  gh: { type: github, orgs: [o], auth: { token_env: GH_TOKEN }, products: { actions: ci } }\n  dp: { type: depot, service: ci, price_per_minute: { default: 0.004 }, auth: { token_env: DP_TOKEN } }\nservices:\n  ci: { category: ci${primary} }\n`);
  assert.ok(both("").some((m) => m.startsWith("services.ci.primary_connector: is required")), both("").join("\n"));
  assert.deepEqual(both(", primary_connector: gh"), []);
    const m = issues(`version: 1\norg: { name: X }\nconnectors:\n  mail: { type: billing-mail, rules: [{ subject: "[x", type: failed }] }\n`);
    assert.ok(m.some((x) => x.startsWith("connectors.mail.rules[0].subject")), m.join("\n"));
  });

  it("E11/E23: credential sets: github needs a token or both app vars; aws keys come in pairs", () => {
    assert.ok(issues("version: 1\norg: { name: X }\nconnectors:\n  gh: { type: github, orgs: [o] }\n").some((m) => m.startsWith("connectors.gh.auth")));
    assert.ok(issues("version: 1\norg: { name: X }\nconnectors:\n  gh: { type: github, orgs: [o], auth: { app_id_env: APP } }\n").some((m) => m.startsWith("connectors.gh.auth")));
    assert.ok(issues("version: 1\norg: { name: X }\nconnectors:\n  aws: { type: aws-cost-explorer, auth: { access_key_id_env: AK } }\n").some((m) => m.startsWith("connectors.aws.auth")));
    assert.deepEqual(issues("version: 1\norg: { name: X }\nconnectors:\n  aws: { type: aws-cost-explorer }\n"), []);
    const app = "version: 1\norg: { name: X }\nconnectors:\n  gh: { type: github, orgs: [o], auth: { app_id_env: APP, private_key_env: KEY, token_env: TOK } }\n";
    assert.ok(msgs(app, { DATABASE_URL: "x" }).some((m) => m.startsWith("connectors.gh.auth: ")), msgs(app, { DATABASE_URL: "x" }).join("\n"));
    assert.deepEqual(msgs(app, { DATABASE_URL: "x", TOK: "t" }), []);
    const aws = "version: 1\norg: { name: X }\nconnectors:\n  aws: { type: aws-cost-explorer, auth: { access_key_id_env: AK, secret_access_key_env: SK } }\n";
    assert.ok(msgs(aws, { DATABASE_URL: "x", AK: "a" }).some((m) => m.startsWith("connectors.aws.auth: ")));
    assert.deepEqual(msgs(aws, { DATABASE_URL: "x" }), []); // neither set: the SDK default chain
  });

  it("E12: a builtin category's group override is applied", () => {
    const c = parseConfig(`${MIN}taxonomy: { categories: { ai-tooling: { name: AI tools, group: tooling } } }\n`);
    assert.equal(c.categories.find((k) => k.id === "ai-tooling")!.group, "tooling");
    assert.ok(issues(`${MIN}taxonomy: { categories: { mine: { name: Mine } } }\n`).some((m) => m.startsWith("taxonomy.categories.mine.group")));
  });

  it("E24: loadConfig keeps the read error code", async () => {
    await assert.rejects(loadConfig("/nonexistent/highwater.yaml"), (e: unknown) => e instanceof ConfigError && /ENOENT/.test(e.message));
  });

  it("openai's org and project limits are read from the API: a hand-kept org_limit or project_limits is a config error", () => {
    for (const k of ["org_limit: { monthly: 5 }", "project_limits: []"]) {
      const found = issues(`version: 1\norg: { name: X }\nconnectors:\n  oa: { type: openai, limits: { ${k} } }\n`);
      assert.ok(found.some((m) => m.startsWith(`connectors.oa.limits.${k.split(":")[0]}`)), `${k}: ${found.join("\n")}`);
    }
  });

  it("keys nothing reads are config errors, not silently accepted: fx, org.week_start, taxonomy.tags, contributor set.tags", () => {
    const base = "version: 1\norg: { name: X }\n";
    const cases: [string, string][] = [
      [`${base}fx: { provider: static, rates: { EUR: 1.1 } }\n`, "fx"],
      ["version: 1\norg: { name: X, week_start: sunday }\n", "org.week_start"],
      [`${base}taxonomy: { tags: { team: { values: [a] } } }\n`, "taxonomy.tags"],
      [`${base}contributors:\n  - match: { connector: oa, kind: key, id: k1 }\n    set: { owner: alex, tags: { team: platform } }\n`, "contributors[0].set.tags"],
    ];
    for (const [text, path] of cases) {
      const found = issues(text);
      assert.ok(found.some((m) => m.startsWith(path) && m.includes("unknown key")), `${path}: ${found.join("\n")}`);
    }
  });

  it("E27: limits that only openai reads are rejected on openrouter and anthropic", () => {
    for (const t of ["openrouter", "anthropic"]) {
      const found = issues(`version: 1\norg: { name: X }\nconnectors:\n  ai: { type: ${t}, limits: { balance: { amount: 5, as_of: "2026-12-01" } } }\n`);
      assert.ok(found.some((m) => m.startsWith("connectors.ai.limits.balance")), `${t}: ${found.join("\n")}`);
      assert.deepEqual(issues(`version: 1\norg: { name: X }\nconnectors:\n  ai: { type: ${t}, limits: { auto_recharge: { enabled: false } } }\n`), []);
    }
  });
});
