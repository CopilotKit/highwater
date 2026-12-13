import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeJwt } from "jose";
import { parseConfig } from "../src/config/index.ts";
import { azureCost, type AzureOptions } from "../src/connectors/azure-cost/index.ts";
import { gcpBilling, type GcpOptions } from "../src/connectors/gcp-billing/index.ts";
import { connectorFor } from "../src/connectors/registry.ts";
import type { CollectContext, FactInput } from "../src/connectors/types.ts";
import { connect, loadFacts, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The Google Cloud (BigQuery billing export) and Azure (Cost Management query) connectors, against synthetic fixtures
 * shaped like the real responses: a BigQuery jobs.query answer and its next page, and a Cost Management query answer
 * with a nextLink. Service-account and client-credential tokens come from a fake token endpoint.
 */
type Json = Record<string, unknown>;
interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

// A throwaway key made for this run: the leak check sees no key material in the repository.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const SA_JSON = JSON.stringify({ type: "service_account", project_id: "example-billing", client_email: "reader@example.com", private_key: privateKey });
const TABLE = "example-billing.highwater_billing.gcp_billing_export_resource_v1_000000_000000_000000";
// GUID-shaped ids built here, so the leak check sees no id literal.
const guid = (tail: string) => ["0".repeat(8), "0".repeat(4), "4000", "8000", tail.padStart(12, "0")].join("-");
const SUB = guid("1");
const TENANT = guid("aa");

const ok = (body: unknown) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });

function fakeVendors(calls: Call[], o: { throttleOnce?: boolean } = {}): FetchLike {
  let throttled = false;
  return async (url, init) => {
    calls.push({ method: init?.method ?? "GET", url, headers: init?.headers ?? {}, body: init?.body });
    const u = new URL(url);
    if (u.host === "oauth2.googleapis.com" && u.pathname === "/token") return ok({ access_token: "gcp-token-placeholder", expires_in: 3600 });
    if (u.host === "bigquery.googleapis.com" && u.pathname === "/bigquery/v2/projects/example-billing/queries" && init?.method === "POST") return ok(fixture("gcp-billing-query-1.json"));
    if (u.host === "bigquery.googleapis.com" && u.pathname === "/bigquery/v2/projects/example-billing/queries/job_abc" && u.searchParams.get("pageToken") === "page-2") return ok(fixture("gcp-billing-query-2.json"));
    if (u.host === "login.microsoftonline.com" && u.pathname === `/${TENANT}/oauth2/v2.0/token`) return ok({ access_token: "azure-token-placeholder", expires_in: 3599 });
    if (u.host === "management.azure.com" && (u.pathname === `/subscriptions/${SUB}/providers/Microsoft.CostManagement/query` || u.pathname === "/next-page")) {
      if (o.throttleOnce && !throttled) {
        throttled = true;
        return { ok: false, status: 429, headers: { get: (h: string) => (h === "x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after" ? "0" : null) }, json: async () => ({ error: { code: "429" } }) };
      }
      return ok(fixture(u.searchParams.get("$skiptoken") === "page2" ? "azure-cost-query-2.json" : "azure-cost-query-1.json"));
    }
    if (u.host === "hooks.example.invalid") return ok({});
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
  };
}

const GCP_OPTIONS: GcpOptions = { service: "google-cloud", tables: [TABLE], project: null, location: "US", auth: { service_account_json_env: "GCP_BILLING_SA_JSON" } };
const AZ_OPTIONS: AzureOptions = { service: "azure", subscriptions: { [SUB]: "hq" }, auth: { tenant_id_env: "AZURE_TENANT_ID", client_id_env: "AZURE_CLIENT_ID", client_secret_env: "AZURE_CLIENT_SECRET" } };
const NOW = new Date("2026-12-12T21:00:00Z");

function gcpCtx(fetchImpl: FetchLike, logs: Json[]): CollectContext<GcpOptions> {
  return { id: "gcp", options: GCP_OPTIONS, secrets: { service_account_json_env: SA_JSON }, window: { from: "2026-11-01", to: "2026-12-12", backfill: true }, now: NOW, fetchImpl, log: (m) => logs.push(m) };
}

function azCtx(fetchImpl: FetchLike, logs: Json[]): CollectContext<AzureOptions> {
  return { id: "azure", options: AZ_OPTIONS, secrets: { tenant_id_env: TENANT, client_id_env: "client-id-placeholder", client_secret_env: "client-secret-placeholder" }, window: { from: "2026-11-01", to: "2026-12-12", backfill: true }, now: NOW, fetchImpl, log: (m) => logs.push(m) };
}

const line = (f: FactInput) => `${f.date} ${f.kind} ${f.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} list=${f.list.toFixed(2)} net=${f.net.toFixed(2)}`;
const total = (facts: FactInput[], month: string) => Math.round(facts.filter((f) => f.date.startsWith(month)).reduce((a, f) => a + f.net, 0) * 100) / 100;

describe("gcp-billing connector (BigQuery billing export)", () => {
  it("signs a service-account JWT, queries the export by Pacific day, reads every result page, and nets credits", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    assert.equal(connectorFor("gcp-billing"), gcpBilling);
    const out = await gcpBilling.collect!(gcpCtx(fakeVendors(calls), logs));

    const tok = calls.find((c) => c.url.startsWith("https://oauth2.googleapis.com/token"))!;
    const form = new URLSearchParams(tok.body);
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const claims = decodeJwt(form.get("assertion")!);
    assert.equal(claims.iss, "reader@example.com");
    assert.equal(claims.scope, "https://www.googleapis.com/auth/bigquery.readonly");

    const q = calls.find((c) => c.method === "POST" && c.url.includes("/queries"))!;
    assert.equal(q.headers.Authorization, "Bearer gcp-token-placeholder");
    const body = JSON.parse(q.body!) as { query: string; queryParameters: { name: string; parameterValue: { value: string } }[] };
    assert.match(body.query, /DATE\(usage_start_time, "America\/Los_Angeles"\)/);
    assert.match(body.query, new RegExp(`FROM \`${TABLE.replace(/\./g, "\\.")}\``));
    assert.deepEqual(body.queryParameters.map((p) => [p.name, p.parameterValue.value]), [["from", "2026-11-01"], ["to", "2026-12-12"]]);
    assert.equal(calls.filter((c) => c.url.includes("pageToken=page-2")).length, 1, "the second page is read");

    assert.deepEqual(out.facts.map(line).sort(), [
      "2026-11-30 usage project:demo app > sku:Compute Engine > other:E2 instance core list=12.25 net=10.00",
      "2026-11-30 usage project:demo app > sku:Gemini API > other:Generate content input token count list=40.50 net=40.50",
      "2026-12-01 tax project:demo app list=2.10 net=2.10",
      "2026-12-01 usage project:CI builds > sku:Cloud Storage > other:Standard Storage US Multi-region list=1.75 net=1.75",
      "2026-12-01 usage project:demo app > sku:Gemini API > other:Generate content input token count list=30.00 net=30.00",
    ]);
    assert.equal(total(out.facts, "2026-11"), 50.5);
    assert.equal(total(out.facts, "2026-12"), 33.85);
    assert.equal(out.unreadable, 0);
    assert.ok(logs.some((l) => l.event === "gcp_billing_cost_read" && l.rows === 5));
    assert.ok(logs.some((l) => l.event === "gcp_billing_read" && l.records === 5));
    assert.ok(logs.some((l) => l.event === "gcp_billing_derived" && l.facts === 5));
    assert.ok(!JSON.stringify(logs).includes("PRIVATE KEY") && !JSON.stringify(logs).includes("gcp-token-placeholder"), "no secret in the logs");
  });

  it("rederives the same facts from the raw records alone", async () => {
    const ctx = gcpCtx(fakeVendors([]), []);
    const f = await gcpBilling.fetch!(ctx);
    const a = gcpBilling.derive!(f.records, { id: "gcp", options: GCP_OPTIONS, window: ctx.window, now: NOW, log: () => {} });
    const b = await gcpBilling.collect!(gcpCtx(fakeVendors([]), []));
    assert.deepEqual(a.facts.map(line).sort(), b.facts.map(line).sort());
  });
});

describe("azure-cost connector (Cost Management query)", () => {
  it("gets a client-credentials token, waits out a 429, follows nextLink, and maps subscription > resource group > service > meter", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    assert.equal(connectorFor("azure-cost"), azureCost);
    const out = await azureCost.collect!(azCtx(fakeVendors(calls, { throttleOnce: true }), logs));

    const tok = calls.find((c) => c.url.includes("login.microsoftonline.com"))!;
    const form = new URLSearchParams(tok.body);
    assert.equal(form.get("grant_type"), "client_credentials");
    assert.equal(form.get("scope"), "https://management.azure.com/.default");

    const queries = calls.filter((c) => c.url.startsWith("https://management.azure.com/"));
    // One 429, the retry, then the nextLink page.
    assert.equal(queries.length, 3);
    assert.ok(logs.some((l) => l.event === "http_retry" && l.status === 429));
    const q = JSON.parse(queries[0].body!) as { type: string; timePeriod: { from: string; to: string }; dataset: { granularity: string; grouping: { name: string }[] } };
    assert.equal(q.type, "ActualCost");
    assert.equal(q.dataset.granularity, "Daily");
    assert.deepEqual(q.dataset.grouping.map((g) => g.name), ["ResourceGroupName", "ServiceName", "Meter", "ChargeType"]);
    assert.deepEqual(q.timePeriod, { from: "2026-11-01T00:00:00Z", to: "2026-12-12T23:59:59Z" });
    assert.equal(queries[2].body, queries[0].body, "the nextLink page gets the same body");

    assert.deepEqual(out.facts.map(line).sort(), [
      "2026-11-30 usage account:hq > project:rg-web > sku:Bandwidth > other:Standard Data Transfer Out list=0.75 net=0.75",
      "2026-11-30 usage account:hq > project:rg-web > sku:Virtual Machines > other:D2s v5 list=12.50 net=12.50",
      "2026-12-01 refund account:hq > project:rg-web > sku:Virtual Machines > other:D2s v5 list=-1.50 net=-1.50",
      "2026-12-01 usage account:hq > project:RG-Data > sku:Storage > other:Hot LRS Data Stored list=3.20 net=3.20",
      "2026-12-01 usage account:hq > project:rg-web > sku:Virtual Machines > other:D2s v5 list=11.00 net=11.00",
    ]);
    assert.equal(total(out.facts, "2026-11"), 13.25);
    assert.equal(total(out.facts, "2026-12"), 12.7);
    // The row with no usable UsageDate is not stored, and the read is not complete.
    assert.ok(logs.some((l) => l.event === "azure_read" && l.unreadable === 1));
    assert.ok(!JSON.stringify(logs).includes("client-secret-placeholder") && !JSON.stringify(logs).includes("azure-token-placeholder"), "no secret in the logs");
  });

  it("rederives the same facts from the raw records alone", async () => {
    const ctx = azCtx(fakeVendors([]), []);
    const f = await azureCost.fetch!(ctx);
    const a = azureCost.derive!(f.records, { id: "azure", options: AZ_OPTIONS, window: ctx.window, now: NOW, log: () => {} });
    const b = await azureCost.collect!(azCtx(fakeVendors([]), []));
    assert.deepEqual(a.facts.map(line).sort(), b.facts.map(line).sort());
  });
});

describe("gcp-billing and azure-cost on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("backfills both sources into spend facts whose month totals equal the vendor rows", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  gcp: { type: gcp-billing, tables: [${TABLE}], auth: { service_account_json_env: TEST_GCP_SA } }
  az:
    type: azure-cost
    subscriptions: { "${SUB}": hq }
    auth: { tenant_id_env: TEST_AZ_TENANT, client_id_env: TEST_AZ_CLIENT, client_secret_env: TEST_AZ_SECRET }
services:
  google-cloud: { name: Google Cloud, category: cloud, cost_type: metered, primary_connector: gcp, check_kinds: [project, sku] }
  azure: { name: Microsoft Azure, category: cloud, cost_type: metered, primary_connector: az, check_kinds: [account, project, sku] }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const env = { TEST_GCP_SA: SA_JSON, TEST_AZ_TENANT: TENANT, TEST_AZ_CLIENT: "client-id-placeholder", TEST_AZ_SECRET: "client-secret-placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: NOW, fetchImpl: fakeVendors([]), log: () => {}, outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { gcp: "ok", az: "ok" });
    const facts = await loadFacts(db, "2026-11-01");
    const sum = (svc: string, m: string) => Math.round(facts.filter((f) => f.service === svc && f.day.startsWith(m)).reduce((a, f) => a + f.net, 0) * 100) / 100;
    assert.deepEqual([sum("google-cloud", "2026-11"), sum("google-cloud", "2026-12")], [50.5, 33.85]);
    assert.deepEqual([sum("azure", "2026-11"), sum("azure", "2026-12")], [13.25, 12.7]);
    const raw = (await db.query<{ kind: string; n: number }>("select kind, count(*)::int as n from raw_record group by kind order by kind")).rows;
    assert.deepEqual(raw.map((r) => [r.kind, r.n]), [["azure.cost", 5], ["gcp.cost", 5]]);
  });
});
