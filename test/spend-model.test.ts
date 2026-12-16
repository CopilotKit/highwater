import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config/index.ts";
import type { ContributorRow, FactRow, RunInfo, ServiceRow } from "../src/db.ts";
import type { AlertRow, PlannedAlert } from "../src/spend/alerts.ts";
import { replayMonthPace, type Episode, type Scope } from "../src/spend/checks.ts";
import { budgetFor, evaluateTrends } from "../src/spend/evaluate.ts";
import { ccDue, formatAlert, formatDigest, formatGoLive, notionAlertsLink, type MessageContext } from "../src/spend/messages.ts";
import { buildSeries, monthProjection } from "../src/spend/series.ts";
import { addDays } from "../src/time.ts";
import { Level, type LevelValue } from "../src/types.ts";
import { fixtureSpendConfig } from "./helpers.ts";

/** Series building, budget matching, contributor selection and alert text. Pure: no database. */
const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci, check_kinds: [repo], owner: sam }
people:
  alex: { name: Alex, slack_id: U0ALEX }
  sam: { name: Sam, slack_id: U0SAM }
contributors:
  - match: { connector: github, kind: repo, name: "infra-*" }
    set: { owner: alex }
budgets:
  - scope: { service: ci-runner, kind: repo, name: "api*" }
    monthly: 1000
alerts: { default_route: alerts, mentions: { warn: [alex], urgent: [alex], critical: [alex] } }
outputs: { slack: { channels: { alerts: { webhook_env: X } } } }
checks: { top_contributors: 1 }
`);

const services: ServiceRow[] = [{ id: "ci-runner", name: "CI runner", category: "ci", owner: "sam", primaryConnector: "ci", costType: "metered" }];
const c = (id: number, name: string, parent: number | null = null, kind = "repo", firstSeen: string | null = "2026-11-01"): ContributorRow => ({ id, service: "ci-runner", parent, kind, name, owner: null, firstSeen });
const f = (contributor: number, day: string, list: number): FactRow => ({ service: "ci-runner", connector: "ci", day, kind: "usage", list, net: list, contributor });
const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));

describe("series", () => {
  it("A8: same-named contributors under different parents are two scopes", () => {
    const cs = [c(1, "org-a", null, "org"), c(2, "org-b", null, "org"), c(3, "api", 1), c(4, "api", 2)];
    const set = buildSeries(CONFIG, services, cs, [f(3, "2026-12-01", 10), f(4, "2026-12-01", 20)], "2026-12-01");
    const repos = [...set.all.values()].filter((x) => x.scope.level === "contributor");
    assert.equal(repos.length, 2);
  });

  it("A16: a contributors rule sets the owner of a matching repo", () => {
    const set = buildSeries(CONFIG, services, [c(1, "infra-tools"), c(2, "web")], [f(1, "2026-12-01", 10), f(2, "2026-12-01", 10)], "2026-12-01");
    const byName = new Map([...set.all.values()].filter((x) => x.scope.level === "contributor").map((x) => [x.name, x.scope.owner]));
    assert.equal(byName.get("infra-tools"), "alex");
    assert.equal(byName.get("web"), "sam");
  });

  it("a service that started part way through last month has no month-pace reference (no false CRITICAL)", () => {
    const two: ServiceRow[] = [...services, { id: "new-svc", name: "New", category: "ci", owner: null, primaryConnector: "ci", costType: "metered" }];
    const facts = [...days("2026-09-01", 101).map((d) => f(1, d, 100)), ...days("2026-11-25", 16).map((d) => ({ ...f(2, d, 100), service: "new-svc" }))];
    const set = buildSeries(CONFIG, two, [c(1, "web"), { ...c(2, "x"), service: "new-svc" }], facts, "2026-12-10");
    const x = set.all.get("service:new-svc")!;
    assert.deepEqual(replayMonthPace(x.scope, x.series, CONFIG.checks, null, "2026-12-10"), []);
  });

  it("A9: the month-end projection averages the days it has, and agrees with month pace", () => {
    const set = buildSeries(CONFIG, services, [c(1, "web")], days("2026-12-01", 3).map((d) => f(1, d, 100)), "2026-12-03");
    const s = set.all.get("service:ci-runner")!.series;
    // $300 so far, $100 a day for the 28 days left.
    assert.equal(monthProjection(s, "2026-12-03"), 3100);
    const [e] = replayMonthPace(set.all.get("service:ci-runner")!.scope, s, CONFIG.checks, 1000, "2026-12-03");
    assert.equal(e.days.at(-1)!.value, 3100);
  });
});

describe("budgets and contributor selection", () => {
  it("A7: a budget with scope {service, kind, name} applies to matching contributors", () => {
    const set = buildSeries(CONFIG, services, [c(1, "api-gateway"), c(2, "web")], [f(1, "2026-12-01", 10), f(2, "2026-12-01", 10)], "2026-12-01");
    const x = [...set.all.values()].find((v) => v.name === "api-gateway")!;
    assert.deepEqual(budgetFor(CONFIG, x), { monthly: 1000, dailyWarn: null });
    assert.equal(budgetFor(CONFIG, [...set.all.values()].find((v) => v.name === "web")!), null);
    assert.equal(budgetFor(CONFIG, set.all.get("service:ci-runner")!), null);
  });

  it("A7/E32: every budget scope config check accepts is one budgetFor matches", () => {
    // {service, name} (no kind) passes config check (E32) and is a per-contributor budget (A7).
    const cfg = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci, check_kinds: [repo] }
budgets:
  - scope: { service: ci-runner, name: "web*" }
    monthly: 50
  - scope: { connector: ci, kind: repo }
    monthly: 70
`);
    const set = buildSeries(cfg, services, [c(1, "api-gateway"), c(2, "web")], [f(1, "2026-12-01", 10), f(2, "2026-12-01", 10)], "2026-12-01");
    assert.deepEqual(budgetFor(cfg, [...set.all.values()].find((v) => v.name === "web")!), { monthly: 50, dailyWarn: null });
    assert.deepEqual(budgetFor(cfg, [...set.all.values()].find((v) => v.name === "api-gateway")!), { monthly: 70, dailyWarn: null });
    assert.equal(budgetFor(cfg, set.all.get("service:ci-runner")!), null);
    // Config check rejects the shapes budgetFor cannot match: kind or name without a service or connector.
    assert.throws(() => parseConfig(`
version: 1
org: { name: Example Co }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
budgets:
  - scope: { category: ci, kind: repo }
    monthly: 50
`), /kind and name apply only with service or connector/);
  });

  it("A4: a contributor with an open alert keeps being checked after it drops out of the top N", () => {
    // "big" spends $1,000 a day; "small" spikes on Dec 10-11 and is never the top contributor.
    const ds = days("2026-11-01", 41);
    const facts = ds.flatMap((d) => [f(1, d, 1000), f(2, d, d >= "2026-12-10" ? 400 : 20)]);
    const set = buildSeries(CONFIG, services, [c(1, "big"), c(2, "small")], facts, "2026-12-11");
    const small = [...set.all.values()].find((v) => v.name === "small")!.scope.key;
    const without = evaluateTrends({ config: CONFIG, set, today: "2026-12-11", actions: new Map() }).filter((e) => e.scope.key === small && e.check === "spike");
    assert.equal(without.length, 0);
    const kept = evaluateTrends({ config: CONFIG, set, today: "2026-12-11", actions: new Map(), keep: new Set([small]) }).filter((e) => e.scope.key === small && e.check === "spike");
    assert.equal(kept.length, 1);
  });
});

describe("alert text", () => {
  const scope: Scope = { key: "service:ci-runner", label: "CI runner", level: "service", service: null, category: "ci", owner: null, kind: null };
  const set = { first: "2026-12-01", last: "2026-12-12", all: new Map(), services: [] };
  const ctx: MessageContext = { config: CONFIG, set, todayVendor: "2026-12-12", now: new Date("2026-12-12T20:00:00Z") };
  const planned = (e: Episode): PlannedAlert => ({
    row: { id: 1, alertKey: "k", check: e.check, scopeKey: scope.key, scopeLabel: scope.label, level: e.level, peakLevel: e.peakLevel, sentLevel: Level.OK, state: "open", openedOn: e.openedOn, lastFlaggedOn: e.lastFlaggedOn, closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence: {}, owner: null, notionPageId: null, lastSentDay: null },
    isNew: true,
    notice: "opened",
    episode: e,
    condition: null,
    from: null,
    reason: "new",
  });
  const episode = (check: string, ratio: number | null): Episode => ({ check, scope, openedOn: "2026-12-12", lastFlaggedOn: "2026-12-12", closedOn: null, closeReason: null, level: Level.WARN, peakLevel: Level.WARN, baseline: 0, days: [{ day: "2026-12-12", value: 900, baseline: 0, ratio, level: Level.WARN, partial: true }] });

  it("A10: month pace without a ratio does not print 'undefinedx'", () => {
    assert.doesNotMatch(formatAlert(planned(episode("month_pace", null)), ctx), /undefined/);
  });

  it("A14: a vendor day straddling local midnight is shown on its local date, never as UTC", () => {
    // 6 PM PST on Dec 12 is already Dec 13 in UTC: the open vendor bucket is local "today so far" (Dec 12).
    const late: MessageContext = { ...ctx, todayVendor: "2026-12-13", now: new Date("2026-12-13T02:00:00Z") };
    const e: Episode = {
      ...episode("spike", 3),
      openedOn: "2026-12-11",
      lastFlaggedOn: "2026-12-13",
      days: [
        { day: "2026-12-11", value: 800, baseline: 300, ratio: 2.7, level: Level.WARN, partial: false },
        { day: "2026-12-13", value: 900, baseline: 300, ratio: 3, level: Level.WARN, partial: true },
      ],
    };
    const text = formatAlert(planned(e), late);
    assert.match(text, /\$900\.00 so far today \(Dec 12\)/);
    assert.match(text, /Open since Dec 11/);
    assert.doesNotMatch(text, /UTC|Dec 13|billing day/);
    // Earlier in the day the same bucket is still today, and a closed day is named by its local date.
    const morning: MessageContext = { ...ctx, todayVendor: "2026-12-12", now: new Date("2026-12-12T17:00:00Z") };
    assert.match(formatAlert(planned({ ...e, days: [{ ...e.days[1], day: "2026-12-12" }] }), morning), /so far today \(Dec 12\)/);
    assert.match(formatAlert(planned({ ...e, days: [{ ...e.days[0], partial: false }] }), late), /\$800\.00 on Dec 11/);
  });

  it("A14b: the digest never says UTC and names vendor days by their local date", () => {
    const late: MessageContext = { ...ctx, todayVendor: "2026-12-13", now: new Date("2026-12-13T02:00:00Z") };
    const runs = new Map<string, RunInfo>([["ci", { connector: "ci", lastOkAt: new Date("2026-12-13T01:30:00Z"), lastAttemptAt: null, lastError: null, newestDay: "2026-12-13", unparsed: 0 }]]);
    const text = formatDigest({ ctx: late, alerts: [], runs, localDate: "2026-12-12" });
    assert.doesNotMatch(text, /UTC|billing day/);
    assert.match(text, /newest day Dec 12/);
    assert.match(text, /PST/);
  });

  it("A13: only a new or raised CRITICAL alert has a cc; a new WARN or URGENT alert, and a close, have none", () => {
    const at = (level: LevelValue, notice: PlannedAlert["notice"], isNew = notice === "opened") => {
      const p = planned({ ...episode("spike", 3), level, peakLevel: level });
      return formatAlert({ ...p, isNew, notice, row: { ...p.row, level, peakLevel: level } }, ctx);
    };
    assert.match(at(Level.CRITICAL, "opened"), /\ncc <@U0ALEX>$/);
    assert.match(at(Level.CRITICAL, "raised", false), /\ncc <@U0ALEX>$/);
    assert.doesNotMatch(at(Level.URGENT, "opened"), /\ncc /);
    assert.doesNotMatch(at(Level.URGENT, "raised", false), /\ncc /);
    assert.doesNotMatch(at(Level.WARN, "opened"), /\ncc /);
    assert.doesNotMatch(at(Level.CRITICAL, "closed"), /\ncc /);
  });

  it("A13b: a rise judged by the peak: a raised notice whose peak reached CRITICAL has the cc while today's level is lower", () => {
    const p = planned({ ...episode("spike", 3), level: Level.URGENT, peakLevel: Level.CRITICAL });
    // Only the CRITICAL mentions name anyone: the cc is the route of the level the notice announces (the peak).
    const criticalOnly: MessageContext = { ...ctx, config: { ...CONFIG, alerts: { ...CONFIG.alerts, mentions: { warn: [], urgent: [], critical: ["alex"] } } } };
    const text = formatAlert({ ...p, isNew: false, notice: "raised", row: { ...p.row, level: Level.URGENT, peakLevel: Level.CRITICAL, sentLevel: Level.URGENT } }, criticalOnly);
    assert.match(text, /\ncc <@U0ALEX>$/, text);
    assert.match(text, /\(level rose to CRITICAL\)/, text);
    // A new alert whose peak is CRITICAL is a new CRITICAL alert.
    assert.match(formatAlert({ ...p, row: { ...p.row, level: Level.WARN, peakLevel: Level.CRITICAL } }, ctx), /\ncc <@U0ALEX>$/);
    assert.equal(ccDue({ notice: "raised", row: { level: Level.URGENT, peakLevel: Level.CRITICAL } }), true);
    assert.equal(ccDue({ notice: "raised", row: { level: Level.URGENT, peakLevel: Level.URGENT } }), false);
  });

  it("A11: the digest's Yesterday is yesterday even when the data starts today", () => {
    const one = buildSeries(CONFIG, services, [c(1, "web")], [f(1, "2026-12-12", 50)], "2026-12-12");
    const text = formatDigest({ ctx: { ...ctx, set: one }, alerts: [], runs: new Map(), localDate: "2026-12-12" });
    assert.match(text, /Yesterday \$0\.00, 7 days \$0\.00, month to date \$50\.00 \(net\)/);
  });

  it("A12: the digest's Sources line lists every spend source (runway-only connectors are left out)", () => {
    const cfg = fixtureSpendConfig();
    const runs = new Map<string, RunInfo>();
    const text = formatDigest({ ctx: { ...ctx, config: cfg }, alerts: [], runs, localDate: "2026-12-12" });
    // OpenAI and OpenRouter are spend sources too (API cost per key), so they are listed.
    assert.match(text, /openrouter never read/);
    assert.match(text, /openai never read/);
    assert.match(text, /ci never read/);
  });

  it("Notion Alerts is a Slack link to the Alerts database when one is configured, plain text when not", () => {
    // Made-up ids, built so the leak check sees no id shape.
    const dashed = ["ab".repeat(4), "cd".repeat(2), "ef".repeat(2), "01".repeat(2), "23".repeat(6)].join("-");
    const link = `<https://www.notion.so/${dashed.replace(/-/g, "")}|Notion Alerts>`;
    const withDb = (id: string) => parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
alerts: { default_route: alerts }
outputs: { slack: { channels: { alerts: { webhook_env: X } } }, notion: { alerts_database_id: "${id}" } }
`);
    assert.equal(notionAlertsLink(withDb(dashed)), link);
    assert.equal(notionAlertsLink(withDb(dashed.replace(/-/g, "").toUpperCase())), link);
    assert.equal(notionAlertsLink(CONFIG), "Notion Alerts");
    assert.equal(notionAlertsLink(withDb("not-a-notion-id")), "Notion Alerts");
    const open: AlertRow[] = [{
      id: 1, alertKey: "card_limit:card:c1", check: "card_limit", scopeKey: "card:c1", scopeLabel: "card Ops", level: Level.URGENT, peakLevel: Level.URGENT, sentLevel: Level.OK,
      state: "open", openedOn: "2026-12-12", lastFlaggedOn: "2026-12-12", closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence: {}, owner: null, notionPageId: null, lastSentDay: null,
    }];
    assert.ok(formatGoLive({ ...ctx, config: withDb(dashed) }, open).includes(`They are in the ${link} database.`));
    assert.doesNotMatch(formatGoLive(ctx, open), /Notion/);
    // It promises only what posts: no closing note (CLOSED is in the digest), no daily repeat.
    assert.doesNotMatch(formatGoLive(ctx, open), /closing note|closes|still critical/i);
  });
});
