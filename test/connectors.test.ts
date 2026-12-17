import assert from "node:assert/strict";
import { lookbackFrom, lookbackOf } from "../src/spend/windows.ts";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { awsCostExplorer, toAwsFacts, collectWith, type AwsOptions, type CeRequest, type CeResponse } from "../src/connectors/aws-cost-explorer/index.ts";
import { billingMail, classify, rulesFor, senderName, DEFAULT_RULES } from "../src/connectors/billing-mail/index.ts";
import { classifyCharge, cleanDescriptor } from "../src/connectors/spend-source/classify.ts";
import { brex, toBrexFacts, toCards, type BrexOptions } from "../src/connectors/brex/index.ts";
import { depot, toDepotFacts } from "../src/connectors/depot/index.ts";
import { appJwt, github, monthsCovering, orgToken, toFacts, DEFAULT_PRODUCTS, type UsageItem } from "../src/connectors/github/index.ts";
import { connectorFor, connectorTypes } from "../src/connectors/registry.ts";
import { AmountCounter, firstAmount } from "../src/connectors/money.ts";
import { emptyOutput } from "../src/connectors/types.ts";
import { ApiError, defaultFetch, paginate, requestJson } from "../src/http.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture } from "./helpers.ts";

const usage = (fixture("github-usage.json") as { usageItems: UsageItem[] }).usageItems;

describe("connector registry", () => {
  it("knows the built-in connectors and each describes itself", () => {
    for (const t of ["github", "aws-cost-explorer", "depot", "brex", "ramp", "billing-mail", "openai", "openrouter", "anthropic", "datadog", "vercel", "neon", "gcp-billing", "azure-cost", "claude-code", "posthog", "langsmith", "railway", "cloudflare", "expo", "plaid", "mercury", "xai", "elevenlabs"]) {
      const c = connectorFor(t);
      assert.ok(c, t);
      assert.equal(c!.describe.type, t);
      assert.ok(c!.describe.credentials.length > 0);
    }
    assert.equal(connectorTypes().length, 24);
    assert.equal(connectorFor("nope"), null);
  });
});

describe("github", () => {
  it("turns billing lines into org > repo > sku facts with list, discount and net", () => {
    const { facts, skipped } = toFacts("example-org", usage, DEFAULT_PRODUCTS, "2026-11-01", "2026-11-30");
    assert.equal(skipped, 1); // copilot has no service
    const api = facts.find((f) => f.path[1].id === "api")!;
    // Two lines for the same repo, sku and day are summed.
    assert.equal(api.list, 252);
    assert.equal(api.discount, 30);
    assert.equal(api.net, 222);
    assert.equal(api.quantity, 6000);
    assert.deepEqual(api.path.map((p) => p.kind), ["org", "repo", "sku"]);
    assert.equal(facts.find((f) => f.service === "github-storage")!.path[1].id, "assets");
  });

  it("keeps only days inside the window", () => {
    assert.equal(toFacts("example-org", usage, DEFAULT_PRODUCTS, "2026-11-08", "2026-11-08").facts.length, 2);
  });

  it("covers every month of a window", () => {
    assert.deepEqual(monthsCovering("2026-10-15", "2027-01-02").map((m) => `${m.year}-${m.month}`), ["2026-10", "2026-11", "2026-12", "2027-1"]);
  });

  it("signs a GitHub App JWT with RS256", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwt = appJwt("12345", privateKey.export({ type: "pkcs1", format: "pem" }).toString(), new Date("2026-12-12T00:00:00Z"));
    const [h, b, s] = jwt.split(".");
    assert.equal(JSON.parse(Buffer.from(b, "base64url").toString()).iss, "12345");
    assert.ok(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url")));
  });

  it("exchanges the app JWT for an installation token, then reads each month", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      const body = url.endsWith("/installation") ? { id: 7 } : url.includes("access_tokens") ? { token: "placeholder-installation" } : { usageItems: usage };
      return { ok: true, status: 200, json: async () => body };
    };
    const secrets = { app_id_env: "1", private_key_env: privateKey.export({ type: "pkcs1", format: "pem" }).toString() };
    assert.equal(await orgToken(fetchImpl, "example-org", secrets, new Date()), "placeholder-installation");
    const out = await github.collect!({ id: "gh", options: { orgs: ["example-org"], auth: { token_env: null, app_id_env: "A", private_key_env: "B" }, products: {} }, secrets, window: { from: "2026-11-01", to: "2026-11-30", backfill: true }, now: new Date(), fetchImpl, log: () => {} });
    assert.ok(calls.includes("GET /organizations/example-org/settings/billing/usage"));
    assert.equal(out.facts.length, 4);
  });
});

describe("aws cost explorer", () => {
  const o: AwsOptions = { service: "aws", region: "us-east-1", accounts: { "acct-shared": "Shared" }, auth: { access_key_id_env: null, secret_access_key_env: null, session_token_env: null } };
  const usageRes: CeResponse = {
    ResultsByTime: [
      {
        TimePeriod: { Start: "2026-12-01" },
        Groups: [
          { Keys: ["acct-shared", "Amazon Elastic Compute Cloud - Compute"], Metrics: { UnblendedCost: { Amount: "100.5", Unit: "USD" }, NetUnblendedCost: { Amount: "80.5", Unit: "USD" } } },
          { Keys: ["acct-sandbox", "AWS CloudTrail"], Metrics: { UnblendedCost: { Amount: "0", Unit: "USD" }, NetUnblendedCost: { Amount: "0", Unit: "USD" } } },
        ],
      },
    ],
    DimensionValueAttributes: [{ Value: "acct-sandbox", Attributes: { description: "Sandbox" } }],
  };
  const specialRes: CeResponse = {
    ResultsByTime: [{ TimePeriod: { Start: "2026-12-01" }, Groups: [{ Keys: ["acct-shared", "Credit"], Metrics: { UnblendedCost: { Amount: "-25", Unit: "USD" } } }, { Keys: ["acct-shared", "Tax"], Metrics: { UnblendedCost: { Amount: "8", Unit: "USD" } } }] }],
  };

  const detailRes = (svc: string, type: string, list: string, net: string, qty?: string): CeResponse => ({
    ResultsByTime: [{ TimePeriod: { Start: "2026-12-01" }, Groups: [{ Keys: [svc, type], Metrics: { UnblendedCost: { Amount: list, Unit: "USD" }, NetUnblendedCost: { Amount: net, Unit: "USD" }, ...(qty ? { UsageQuantity: { Amount: qty, Unit: "Hrs" } } : {}) } }] }],
  });
  const detail = [
    { account: "acct-shared", pages: [detailRes("Amazon Elastic Compute Cloud - Compute", "USE1-BoxUsage:m7i.large", "100.5", "80.5", "720")] },
    { account: "acct-sandbox", pages: [detailRes("AWS CloudTrail", "USE1-PaidEventsRecorded", "0", "0")] },
  ];

  it("maps usage to account > service > usage type with list, net and quantity, and credits and tax to their own kinds", () => {
    const facts = toAwsFacts([usageRes], detail, [specialRes], o);
    assert.equal(facts.length, 3); // the zero row is dropped
    const ec2 = facts.find((f) => f.kind === "usage")!;
    assert.equal(ec2.list, 100.5);
    assert.equal(ec2.net, 80.5);
    assert.equal(ec2.discount, 20);
    assert.equal(ec2.path[0].name, "Shared");
    assert.deepEqual(ec2.path.slice(1).map((p) => p.name), ["Amazon Elastic Compute Cloud - Compute", "USE1-BoxUsage:m7i.large"]);
    assert.equal(ec2.quantity, 720);
    assert.equal(ec2.unit, "Hrs");
    assert.equal(facts.find((f) => f.kind === "credit")!.net, -25);
    assert.equal(facts.find((f) => f.kind === "tax")!.net, 8);
  });

  it("re-reads the month to date, and the previous month until the 5th", () => {
    const lb = lookbackOf(awsCostExplorer.describe);
    assert.equal(lookbackFrom(lb, "2026-12-12", "2026-12-12"), "2026-12-01");
    assert.equal(lookbackFrom(lb, "2026-12-04", "2026-12-04"), "2026-11-01");
    assert.equal(lookbackFrom(lb, "2026-12-03", "2026-12-06"), "2026-11-30"); // after an outage: from the last read, less 3 days
  });

  it("a 13-month backfill of a busy account reads past 50 pages (production: 'more than 50 pages' on 12/12)", async () => {
    let calls = 0;
    const send = async (r: CeRequest): Promise<CeResponse> => {
      calls++;
      const page = Number(r.NextPageToken ?? 0);
      if (r.GroupBy[1]?.Key === "USAGE_TYPE") return { ...detailRes("AWS CloudTrail", `T${page}`, "1", "1"), ...(page < 119 ? { NextPageToken: String(page + 1) } : {}) };
      return r.Metrics.includes("NetUnblendedCost") ? { ...usageRes, DimensionValueAttributes: [] } : { ResultsByTime: [] };
    };
    const out = await collectWith({ id: "aws", options: o, secrets: {}, window: { from: "2025-11-01", to: "2026-12-12", backfill: true }, now: new Date(), fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), log: () => {} }, send);
    assert.ok(calls > 120, `calls ${calls}`);
    assert.equal(out.unreadable, 0);
  });

  it("stores an account with hundreds of thousands of daily groups (production: RangeError on the 13-month read, 12/12)", async () => {
    const day = (i: number) => `2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
    const big: CeResponse = { ResultsByTime: Array.from({ length: 336 }, (_, d) => ({ TimePeriod: { Start: day(d) }, Groups: Array.from({ length: 600 }, (_, j) => ({ Keys: ["svc", `T${d}-${j}`], Metrics: { UnblendedCost: { Amount: "1" }, NetUnblendedCost: { Amount: "1" } } })) })) };
    const send = async (r: CeRequest): Promise<CeResponse> => (r.GroupBy[1]?.Key === "USAGE_TYPE" ? big : r.Metrics.includes("NetUnblendedCost") ? usageRes : { ResultsByTime: [] });
    const out = await collectWith({ id: "aws", options: o, secrets: {}, window: { from: "2026-01-01", to: "2026-12-28", backfill: true }, now: new Date(), fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), log: () => {} }, send);
    assert.ok(out.facts.length >= 200_000, `facts ${out.facts.length}`);
  });

  it("pages through results; reads each account with usage by service and usage type", async () => {
    const reqs: CeRequest[] = [];
    const send = async (r: CeRequest): Promise<CeResponse> => {
      reqs.push(r);
      const first = !r.NextPageToken;
      if (r.GroupBy[1]?.Key === "USAGE_TYPE") {
        return JSON.stringify(r.Filter).includes("acct-shared")
          ? detailRes("Amazon Elastic Compute Cloud - Compute", "USE1-BoxUsage:m7i.large", "100.5", "80.5")
          : detailRes("AWS CloudTrail", "USE1-PaidEventsRecorded", "3", "3");
      }
      const isUsage = r.Metrics.includes("NetUnblendedCost");
      return { ...(isUsage ? usageRes : specialRes), ...(isUsage && first ? { NextPageToken: "p2" } : {}) };
    };
    const out = await collectWith({ id: "aws", options: o, secrets: {}, window: { from: "2026-12-01", to: "2026-12-12", backfill: false }, now: new Date(), fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), log: () => {} }, send);
    // 2 pages of account by service, 1 call per account (2) by service and usage type, 1 for credits and tax.
    assert.equal(reqs.length, 5);
    assert.deepEqual(out.facts.filter((f) => f.kind === "usage").map((f) => f.path.map((p) => p.kind)), [["account", "sku", "other"], ["account", "sku", "other"]]);
  });
});

describe("depot", () => {
  const o = { service: "depot", price_per_minute: { default: 0.006 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: null, auth: { token_env: "T" } };
  it("prices each job's billable minutes into repo > workflow > job; absent seconds are zero (Connect JSON)", () => {
    const rows = [
      { repository: "example/api", workflowName: "CI", workflowPath: ".github/workflows/ci.yml", jobName: "test", jobCount: "10", billableSeconds: 6000 },
      { repository: "example/api", workflowName: "CI", workflowPath: ".github/workflows/ci.yml", jobName: "test", jobCount: "2", billableSeconds: "600" },
      { repository: "example/web", workflowName: "E2E", workflowPath: ".github/workflows/e2e.yml", jobName: "e2e (chrome)", jobCount: "3" },
    ];
    const { facts, unreadable } = toDepotFacts("2026-12-10", rows, o);
    assert.equal(unreadable, 0);
    assert.equal(facts.length, 1); // the job with no billable seconds used none
    assert.deepEqual(facts[0].path.map((p) => [p.kind, p.name]), [["other", "GitHub Actions runners"], ["repo", "example/api"], ["other", "CI (.github/workflows/ci.yml)"], ["other", "test"]]);
    assert.equal(facts[0].quantity, 110);
    assert.ok(Math.abs(facts[0].net - 0.66) < 1e-9);
  });
});

describe("brex", () => {
  const o: BrexOptions = { merchants: [{ match: "github", service: "github-actions", items: [] }], exclude: [], auth: { token_env: "T" } };
  it("maps purchases and refunds to charge facts by merchant; an unmapped merchant is held, not a service", () => {
    const { facts, held } = toBrexFacts(
      [
        { id: "t1", card_id: "c1", amount: { amount: 12345, currency: "USD" }, posted_at_date: "2026-12-01", type: "PURCHASE", merchant: { raw_descriptor: "GITHUB, INC." } },
        { id: "t2", card_id: "c1", amount: { amount: -500, currency: "USD" }, posted_at_date: "2026-12-02", type: "REFUND", merchant: { raw_descriptor: "GITHUB, INC." } },
        { id: "t3", card_id: "c1", amount: { amount: 100, currency: "USD" }, posted_at_date: "2026-12-02", type: "REWARDS_CREDIT" },
        { id: "t4", card_id: "c2", amount: { amount: 10000, currency: "EUR" }, usd_equivalent_amount: { amount: 10800, currency: "USD" }, posted_at_date: "2026-12-03", type: "PURCHASE", merchant: { raw_descriptor: "EU SAAS 12345" } },
      ],
      o,
      new Map([["c1", { name: "Cloud card", last4: "1234", holder: null }]]),
    );
    assert.equal(facts.length, 2);
    assert.equal(facts[0].service, "github-actions");
    assert.equal(facts[0].net, 123.45);
    // The line item is the merchant, never the card.
    assert.deepEqual(facts[0].path, [{ kind: "other", id: "GITHUB, INC.", name: "GITHUB, INC." }]);
    assert.equal(facts[1].kind, "refund");
    assert.equal(facts[1].net, -5);
    assert.deepEqual(held, [{ externalId: "t4", date: "2026-12-03", merchant: "EU SAAS 12345", mcc: null, card: "c2", amount: 108, currency: "USD", disposition: "unclassified", reason: null, detail: null, cardLast4: null, cardholder: null }]);
  });
  it("cleans reference numbers out of descriptors, names plans, and matches exclusions on every condition", () => {
    assert.equal(cleanDescriptor("NOTION 621E9B00-0037"), "NOTION");
    assert.equal(cleanDescriptor("SPACESHIP.COM* ER4YJO"), "SPACESHIP.COM");
    assert.equal(cleanDescriptor("OPENAI *CHATGPT SUBSCR"), "OPENAI *CHATGPT SUBSCR");
    const opts = { merchants: [{ match: "^example ai", service: "ai", items: [{ match: "sub", name: "Team plan" }] }], exclude: [{ reason: "travel", match: null, card: null, mcc: ["3000-3350", "4722"] }, { reason: "founder", match: "shop", card: "^founder$", mcc: [] }] };
    const id = (descriptor: string, mcc: string | null = null, cardName: string | null = null) => ({ descriptor, merchantName: "", mcc, cardName });
    assert.deepEqual(classifyCharge(id("EXAMPLE AI* SUB"), opts), { disposition: "service", service: "ai", item: { kind: "sku", id: "Team plan", name: "Team plan" } });
    // A service paid with an excluded card still counts: merchant rules go first.
    assert.equal(classifyCharge(id("EXAMPLE AI", "3001", "founder"), opts).disposition, "service");
    assert.deepEqual(classifyCharge(id("SOME AIRLINE", "3001"), opts), { disposition: "excluded", reason: "travel" });
    assert.deepEqual(classifyCharge(id("SOME SHOP", "5999", "founder"), opts), { disposition: "excluded", reason: "founder" });
    assert.deepEqual(classifyCharge(id("SOME SHOP", "5999", "other card"), opts), { disposition: "unclassified" });
  });
  it("reads card limits and what is left", () => {
    const cards = toCards([{ id: "c1", card_name: "Cloud card", status: "ACTIVE", spend_controls: { spend_limit: { amount: 100000 }, spend_available: { amount: 4000 }, spend_duration: "MONTHLY" } }, { id: "c2", status: "TERMINATED" }]);
    assert.deepEqual(cards, [{ externalId: "c1", name: "Cloud card", limit: 1000, available: 40, period: "MONTHLY", currency: "USD" }]);
  });
});

describe("billing mail", () => {
  const msg = (id: string, from: string, subject: string, snippet = "") => ({ id, from, subject, snippetAmount: firstAmount(snippet), date: new Date("2026-12-11T10:00:00Z") });
  it("classifies payment notices and counts what it cannot read", () => {
    const r = classify(
      [
        msg("m1", "Example Cloud Billing <billing@cloud.example>", "Your payment of $1,390.00 was declined"),
        msg("m2", "noreply@saas.example", "Payment failed for invoice 42", "We could not charge $99.00"),
        msg("m3", "Card Co <alerts@cards.example>", "Your card has reached 90% of its limit"),
        msg("m4", "news@vendor.example", "Our December newsletter"),
      ],
      DEFAULT_RULES,
    );
    assert.deepEqual(r.events.map((e) => [e.type, e.vendor, e.amount]), [
      ["declined", "Example Cloud Billing", 1390],
      ["failed", "saas", 99],
      ["limit_warning", "Card Co", null],
    ]);
    assert.equal(r.unparsed, 1);
  });
  it("stores only what derive needs: no snippet, and no sender or subject of a message no rule matched; rederive is unchanged", async () => {
    const gmail: Record<string, { from: string; subject: string; snippet: string }> = {
      m1: { from: "Acme Billing <billing@acme.example>", subject: "Payment failed for invoice 42", snippet: "Hi Jane Doe, we could not charge $99.00 to your card ending 4242" },
      m2: { from: "jane.doe@personal.example", subject: "Lunch on Friday?", snippet: "Jane's home address is 1 Main St" },
      m3: { from: "Card Co <alerts@cards.example>", subject: "Your payment of $1,390.00 was declined", snippet: "Dear Jane Doe, call us at 555-0100" },
    };
    const fetchImpl: FetchLike = async (url) => {
      const u = new URL(url);
      const id = u.pathname.split("/").pop()!;
      const body =
        u.host === "oauth2.googleapis.com"
          ? { access_token: "placeholder" }
          : u.pathname.endsWith("/messages")
            ? { messages: Object.keys(gmail).map((k) => ({ id: k })) }
            : { id, snippet: gmail[id].snippet, internalDate: String(Date.parse("2026-12-11T10:00:00Z")), payload: { headers: [{ name: "From", value: gmail[id].from }, { name: "Subject", value: gmail[id].subject }] } };
      return { ok: true, status: 200, json: async () => body };
    };
    const options = { query: "q", max_messages: 10, rules: [], default_rules: true, auth: { client_id_env: "A", client_secret_env: "B", refresh_token_env: "C" } };
    const window = { from: "2026-12-09", to: "2026-12-12", backfill: false };
    const f = await billingMail.fetch!({ id: "mail", options, secrets: { client_id_env: "a", client_secret_env: "b", refresh_token_env: "c" }, window, now: new Date("2026-12-12T10:00:00Z"), fetchImpl, log: () => {} });
    const stored = JSON.stringify(f.records);
    for (const secret of ["Jane Doe", "4242", "555-0100", "1 Main St", "jane.doe@personal.example", "Lunch on Friday", "\"snippet\""]) assert.ok(!stored.includes(secret), `stored raw records hold ${JSON.stringify(secret)}: ${stored}`);
    assert.deepEqual(f.records.map((r) => (r.payload as { snippetAmount?: number | null }).snippetAmount), [99, undefined, null]);
    // Every message is still stored (by id and day), so an unmatched one is still counted on rederive.
    assert.equal(f.records.length, 3);
    // Derive from the stored records (as read back from the database): the same events and unparsed count as before.
    const expected = {
      events: [
        { externalId: "m1", vendor: "Acme Billing", type: "failed", amount: 99, currency: "USD", card: null, seenAt: "2026-12-11T10:00:00.000Z", summary: "Payment failed for invoice 42" },
        { externalId: "m3", vendor: "Card Co", type: "declined", amount: 1390, currency: "USD", card: null, seenAt: "2026-12-11T10:00:00.000Z", summary: "Your payment of $1,390.00 was declined" },
      ],
      unparsed: 1,
    };
    for (let i = 0; i < 2; i++) {
      const out = billingMail.derive!(JSON.parse(stored), { id: "mail", options, window, now: new Date("2026-12-12T10:00:00Z"), log: () => {} });
      assert.deepEqual({ events: out.paymentEvents.map((e) => ({ ...e, seenAt: e.seenAt.toISOString() })), unparsed: out.unparsed }, expected);
    }
  });
  it("reads names and amounts", () => {
    assert.equal(senderName("billing@acme.example.com"), "example");
    assert.equal(firstAmount("total US$ 12.50 due"), 12.5);
    assert.equal(firstAmount("no money here"), null);
  });
});

describe("output contract", () => {
  it("starts empty", () => {
    assert.deepEqual(emptyOutput(), { facts: [], held: [], paymentEvents: [], cards: [], unparsed: 0, unreadable: 0 });
  });
});

type Logged = Record<string, unknown>;

/** A real local HTTP server for the retry tests. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const { port } = srv.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

describe("connector fixes (CR round 1)", () => {
  it("E1: firstAmount reads the whole amount", () => {
    assert.equal(firstAmount("$1234.56"), 1234.56);
    assert.equal(firstAmount("charged $12345 today"), 12345);
    assert.equal(firstAmount("Your payment of $1,390.00 was declined"), 1390);
    assert.equal(firstAmount("total US$ 12.50 due"), 12.5);
    assert.equal(firstAmount("no money here"), null);
  });

  it("E7: requestJson honours Retry-After on a 429, logs the retry, then succeeds (real HTTP)", async () => {
    let n = 0;
    const srv = await serve((_req, res) => {
      n++;
      if (n === 1) {
        res.writeHead(429, { "Retry-After": "2", "Content-Type": "application/json" });
        res.end("{}");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }
    });
    try {
      const waits: number[] = [];
      const logs: Logged[] = [];
      const body = await requestJson(defaultFetch, "test", `${srv.url}/v1/thing?secret=s`, { tries: 2, sleep: async (ms) => void waits.push(ms), log: (m) => logs.push(m) });
      assert.deepEqual(body, { ok: true });
      assert.deepEqual(waits, [2000]);
      assert.deepEqual(logs, [{ event: "http_retry", source: "test", path: "/v1/thing", status: 429, attempt: 1, wait_ms: 2000 }]);
    } finally {
      await srv.close();
    }
  });

  it("waits as long as Azure Cost Management's own retry-after header says on a 429 (real HTTP)", async () => {
    let n = 0;
    const srv = await serve((_req, res) => {
      n++;
      if (n === 1) {
        res.writeHead(429, { "x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after": "24", "Content-Type": "application/json" });
        res.end("{}");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }
    });
    try {
      const waits: number[] = [];
      const body = await requestJson(defaultFetch, "azure-cost", `${srv.url}/query`, { tries: 2, sleep: async (ms) => void waits.push(ms) });
      assert.deepEqual(body, { ok: true });
      assert.deepEqual(waits, [24000]);
    } finally {
      await srv.close();
    }
  });

  it("E7: tries 0 still throws an ApiError, there is no sleep after the last try, and a network error keeps its code", async () => {
    const waits: number[] = [];
    const fail: FetchLike = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await assert.rejects(requestJson(fail, "test", "https://example.invalid/p", { tries: 0, sleep: async (ms) => void waits.push(ms) }), ApiError);
    await assert.rejects(requestJson(fail, "test", "https://example.invalid/p", { tries: 3, sleep: async (ms) => void waits.push(ms) }), (e: unknown) => e instanceof ApiError && e.status === 503);
    assert.equal(waits.length, 2);
    const srv = await serve((_req, res) => res.end());
    await srv.close();
    await assert.rejects(requestJson(defaultFetch, "test", `${srv.url}/p`, { tries: 1 }), (e: unknown) => e instanceof ApiError && /ECONNREFUSED/.test(e.message));
  });

  it("E10: depot counts a job whose billable seconds are not a number, never storing it as $0", () => {
    const r = toDepotFacts("2026-12-10", [{ repository: "a", jobName: "x", billableSeconds: "n/a" }, { repository: "b", jobName: "y", billableSeconds: 300 }], { service: "depot", price_per_minute: { default: 1 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: null, auth: { token_env: "T" } });
    assert.equal(r.facts.length, 1);
    assert.equal(r.unreadable, 1);
  });

  it("E14/E35: a Gmail message with no internalDate is dated now, and billing_mail_read has the window and ms", async () => {
    const fetchImpl: FetchLike = async (url) => {
      const u = new URL(url);
      const body = u.host === "oauth2.googleapis.com" ? { access_token: "placeholder" } : u.pathname.endsWith("/messages") ? { messages: [{ id: "m1" }] } : { id: "m1", payload: { headers: [{ name: "From", value: "Acme <b@acme.example>" }, { name: "Subject", value: "Payment failed for $5.00" }] } };
      return { ok: true, status: 200, json: async () => body };
    };
    const logs: Logged[] = [];
    const now = new Date("2026-12-12T10:00:00Z");
    const out = await billingMail.collect!({ id: "mail", options: { query: "q", max_messages: 10, rules: [], default_rules: true, auth: { client_id_env: "A", client_secret_env: "B", refresh_token_env: "C" } }, secrets: { client_id_env: "a", client_secret_env: "b", refresh_token_env: "c" }, window: { from: "2026-12-09", to: "2026-12-12", backfill: false }, now, fetchImpl, log: (m) => logs.push(m) });
    assert.equal(out.paymentEvents[0].seenAt.toISOString(), now.toISOString());
    const read = logs.find((l) => l.event === "billing_mail_read")!;
    assert.equal(read.from, "2026-12-09");
    assert.equal(read.to, "2026-12-12");
    assert.equal(read.undated, 1);
    assert.equal(typeof read.ms, "number");
  });

  it("E17: a non-USD charge with no USD equivalent is skipped and counted, not stored as USD", () => {
    const o: BrexOptions = { merchants: [], exclude: [], auth: { token_env: "T" } };
    const r = toBrexFacts([{ id: "t1", card_id: "c1", amount: { amount: 10000, currency: "EUR" }, posted_at_date: "2026-12-03", type: "PURCHASE" }, { id: "t2", card_id: "c1", amount: {}, posted_at_date: "2026-12-03", type: "PURCHASE" }], o, new Map());
    assert.equal(r.facts.length, 0);
    assert.equal(r.nonUsd, 1);
    assert.equal(r.invalidAmounts, 1);
  });

  it("E18: paginate logs page_cap_hit and throws instead of returning a silent partial read", async () => {
    const logs: Logged[] = [];
    await assert.rejects(paginate({ source: "test", what: "/items", maxPages: 3, log: (m) => logs.push(m) }, async (c: number | null) => ({ items: [c ?? 0], next: (c ?? 0) + 1 })), ApiError);
    assert.deepEqual(logs, [{ event: "page_cap_hit", source: "test", what: "/items", pages: 3, items: 3 }]);
    // Through a real connector: Brex that always returns a next cursor.
    const brexLogs: Logged[] = [];
    const fetchImpl: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({ items: [], next_cursor: "more" }) });
    await assert.rejects(brex.collect!({ id: "cards", options: { merchants: [], exclude: [], auth: { token_env: "T" } }, secrets: { token_env: "t" }, window: { from: "2026-12-01", to: "2026-12-12", backfill: false }, now: new Date(), fetchImpl, log: (m) => brexLogs.push(m) }), ApiError);
    assert.ok(brexLogs.some((l) => l.event === "page_cap_hit" && l.source === "brex"), JSON.stringify(brexLogs));
  });

  it("E20: configured mail rules go first and the default rules still apply unless turned off", () => {
    const mine = { from: "brex", subject: "declined", type: "declined" as const, vendor: "Brex" };
    assert.deepEqual(rulesFor({ rules: [mine], default_rules: true }), [mine, ...DEFAULT_RULES]);
    assert.deepEqual(rulesFor({ rules: [mine], default_rules: false }), [mine]);
  });

  it("E22: missing or non-numeric amounts are counted, not silently stored as $0", () => {
    const bad = [{ ...usage[0], grossAmount: "n/a" as unknown as number }];
    assert.equal(toFacts("example-org", bad, DEFAULT_PRODUCTS, "2026-11-01", "2026-11-30").invalidAmounts, 1);
    const counter = new AmountCounter();
    toAwsFacts([], [{ account: "a", pages: [{ ResultsByTime: [{ TimePeriod: { Start: "2026-12-01" }, Groups: [{ Keys: ["s", "u"], Metrics: { UnblendedCost: { Amount: "5" } } }] }] }] }], [],{ service: "aws", region: "r", accounts: {}, auth: { access_key_id_env: null, secret_access_key_env: null, session_token_env: null } }, counter);
    assert.equal(counter.invalid, 1);
  });

  it("a Cost Explorer answer without ResultsByTime, or a Brex page without items, fails the read (never 'no spend')", async () => {
    const o: AwsOptions = { service: "aws", region: "r", accounts: {}, auth: { access_key_id_env: null, secret_access_key_env: null, session_token_env: null } };
    const window = { from: "2026-12-10", to: "2026-12-12", backfill: false };
    const send = async () => ({ $metadata: { httpStatusCode: 200 } }) as CeResponse;
    await assert.rejects(collectWith({ id: "aws", options: o, secrets: {}, window, now: new Date(), fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }), log: () => {} }, send), ApiError);
    const fetchImpl: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({ data: [], next_cursor: null }) });
    await assert.rejects(brex.collect!({ id: "cards", options: { merchants: [], exclude: [], auth: { token_env: "T" } }, secrets: { token_env: "t" }, window, now: new Date(), fetchImpl, log: () => {} }), ApiError);
  });

  it("unreadable amounts are not stored and are counted as unreadable (the read is not complete)", async () => {
    const o: AwsOptions = { service: "aws", region: "r", accounts: {}, auth: { access_key_id_env: null, secret_access_key_env: null, session_token_env: null } };
    const accounts: CeResponse = { ResultsByTime: [{ TimePeriod: { Start: "2026-12-11" }, Groups: [{ Keys: ["a", "s"], Metrics: { UnblendedCost: { Amount: "5" }, NetUnblendedCost: { Amount: "5" } } }] }] };
    const res: CeResponse = { ResultsByTime: [{ TimePeriod: { Start: "2026-12-11" }, Groups: [{ Keys: ["s", "u"], Metrics: { UnblendedCost: { Amount: "n/a" }, NetUnblendedCost: { Amount: "5" } } }] }] };
    const out = await collectWith({ id: "aws", options: o, secrets: {}, window: { from: "2026-12-10", to: "2026-12-12", backfill: false }, now: new Date(), fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }), log: () => {} }, async (req) => (req.GroupBy[1]?.Key === "USAGE_TYPE" ? res : req.Metrics.length === 2 ? accounts : { ResultsByTime: [] }));
    assert.deepEqual(out.facts, []);
    assert.equal(out.unreadable, 1);
  });

  it("E35: connector read logs carry the window and ms", async () => {
    const logs: Logged[] = [];
    const fetchImpl: FetchLike = async (url) => ({ ok: true, status: 200, json: async () => (url.includes("/v2/cards") ? { items: [] } : url.includes("ByJob") ? { jobs: [{ repository: "x", jobName: "j", billableSeconds: "weird" }] } : url.includes("ByProject") ? {} : url.includes("Series") ? { days: [] } : { items: [] }) });
    const window = { from: "2026-12-11", to: "2026-12-12", backfill: false };
    await brex.collect!({ id: "cards", options: { merchants: [], exclude: [], auth: { token_env: "T" } }, secrets: { token_env: "t" }, window, now: new Date(), fetchImpl, log: (m) => logs.push(m) });
    await depot.collect!({ id: "depot", options: { service: "depot", price_per_minute: { default: 0.006 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: null, auth: { token_env: "T" } }, secrets: { token_env: "t" }, window, now: new Date(), fetchImpl, log: (m) => logs.push(m) });
    const b = logs.find((l) => l.event === "brex_read")!;
    assert.equal(b.from, "2026-12-11");
    assert.equal(b.to, "2026-12-12");
    assert.equal(typeof b.ms, "number");
    const d = logs.find((l) => l.event === "depot_read")!;
    assert.equal(typeof d.ms, "number");
    assert.equal(logs.find((l) => l.event === "depot_derived")!.unreadable, 2);
  });

  it("Brex posted_at_start has no zone suffix (the API answers 400 to a trailing Z)", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url) => (urls.push(url), { ok: true, status: 200, json: async () => ({ items: [] }) });
    const window = { from: "2026-10-01", to: "2026-12-12", backfill: true };
    await brex.collect!({ id: "cards", options: { merchants: [], exclude: [], auth: { token_env: "T" } }, secrets: { token_env: "t" }, window, now: new Date(), fetchImpl, log: () => {} });
    const tx = new URL(urls.find((u) => u.includes("/v2/transactions/card/primary"))!);
    assert.equal(tx.searchParams.get("posted_at_start"), "2026-10-01T00:00:00");
  });
});
