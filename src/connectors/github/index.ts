import { createSign } from "node:crypto";
import { envName, list, object, optional, record, string } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { listField } from "../../http.ts";
import { PRODUCT } from "../../name.ts";
import { AmountCounter } from "../money.ts";
import type { FetchLike, LogFn } from "../../types.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { datedRows, fact, FactMerger, isDay } from "../facts.ts";
import { append, bucketRecords, bucketRows, groupBy, viaRaw } from "../raw.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

const API = "https://api.github.com";
const SOURCE = "github";

export interface GitHubOptions {
  orgs: string[];
  auth: { token_env: string | null; app_id_env: string | null; private_key_env: string | null };
  /** GitHub billing product -> service id. Products not listed are skipped. */
  products: Record<string, string>;
}

const optionsSchema = object({
  orgs: list(string()),
  auth: object({ token_env: optional(envName()), app_id_env: optional(envName()), private_key_env: optional(envName()) }),
  products: record(string()),
});

/** One line of GET /organizations/{org}/settings/billing/usage. */
export interface UsageItem {
  date: string;
  product: string;
  sku: string;
  quantity: number;
  unitType: string;
  pricePerUnit: number;
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  organizationName?: string;
  repositoryName?: string;
}

export const DEFAULT_PRODUCTS: Record<string, string> = { actions: "github-actions", git_lfs: "github-storage", packages: "github-storage" };

/** Months (year, month) that cover [from, to]. */
export function monthsCovering(from: string, to: string): { year: number; month: number }[] {
  const out: { year: number; month: number }[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const ey = Number(to.slice(0, 4));
  const em = Number(to.slice(5, 7));
  while (y < ey || (y === ey && m <= em)) {
    out.push({ year: y, month: m });
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/**
 * Billing usage lines -> facts at org > repo > sku (runner type) per billing day (a UTC day).
 * Lines outside [from, to] and products without a service are dropped. Same key twice = summed.
 * A line with no date or a money amount that is missing or not a number is not stored (never as $0):
 * it is counted in `unreadable`, and each bad amount in `invalidAmounts`.
 */
export function toFacts(org: string, items: UsageItem[], products: Record<string, string>, from: string, to: string): { facts: FactInput[]; skipped: number; invalidAmounts: number; unreadable: number } {
  const merged = new FactMerger();
  const money = new AmountCounter();
  let skipped = 0;
  let unreadable = 0;
  for (const it of items) {
    const service = products[it.product];
    const date = String(it.date).slice(0, 10);
    if (!service) {
      skipped++;
      continue;
    }
    if (!isDay(date)) {
      unreadable++;
      continue;
    }
    if (date < from || date > to) continue;
    const list = money.read(it.grossAmount);
    const discount = money.read(it.discountAmount);
    const net = money.read(it.netAmount);
    if (list == null || discount == null || net == null) {
      unreadable++;
      continue;
    }
    const repo = it.repositoryName || "(no repository)";
    const path: FactInput["path"] = [
      { kind: "org", id: org, name: org },
      { kind: "repo", id: repo, name: repo },
      { kind: "sku", id: it.sku, name: it.sku },
    ];
    merged.add(`${service}|${date}|${repo}|${it.sku}`, fact({ service, date, path, list, discount, net, quantity: money.orZero(it.quantity), unit: it.unitType ?? null }));
  }
  return { facts: merged.facts(), skipped, invalidAmounts: money.invalid, unreadable };
}

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString("base64url");
}

/** A short-lived JWT for a GitHub App (RS256). */
export function appJwt(appId: string, privateKeyPem: string, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKeyPem);
  return `${head}.${body}.${b64url(sig)}`;
}

const ghHeaders = (token: string) => ({
  ...bearer(token),
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": PRODUCT,
});

/** The REST client for one token (an installation token, the app's JWT or the plain token). */
const githubClient = (fetchImpl: FetchLike, token: string, log?: LogFn): VendorClient => vendorClient({ source: SOURCE, base: API, headers: ghHeaders(token), fetchImpl, log });

/** A token for one org: the app's installation token when an app is configured, else the plain token. */
export async function orgToken(fetchImpl: FetchLike, org: string, secrets: Record<string, string>, now: Date, log?: LogFn): Promise<string> {
  if (secrets.app_id_env && secrets.private_key_env) {
    const jwt = appJwt(secrets.app_id_env, secrets.private_key_env.replace(/\\n/g, "\n"), now);
    const app = githubClient(fetchImpl, jwt, log);
    const inst = (await app.get(`/orgs/${encodeURIComponent(org)}/installation`)) as { id?: number };
    if (!inst.id) throw new ConnectorError(`github: the app is not installed on ${org}`);
    const tok = (await app.post(`/app/installations/${inst.id}/access_tokens`, "{}")) as { token?: string };
    if (!tok.token) throw new ConnectorError("github: no installation token returned");
    return tok.token;
  }
  if (secrets.token_env) return secrets.token_env;
  throw new ConnectorError("github: set auth.token_env, or auth.app_id_env and auth.private_key_env");
}

/** Raw record kind (raw store): billing usage lines by day, org, product, SKU and repository. */
export const GITHUB_USAGE = "github.usage";

/** One stored usage line: the org it was read for, and the line as GitHub sent it. */
interface OrgLine {
  org: string;
  item: UsageItem;
}

/** The vendor read: every usage line of every month that touches the window (the API returns whole months). */
async function fetchGitHub(ctx: CollectContext<GitHubOptions>): Promise<FetchOutput> {
  const lines: OrgLine[] = [];
  let unreadable = 0;
  const months = monthsCovering(ctx.window.from, ctx.window.to);
  for (const org of ctx.options.orgs) {
    const client = githubClient(ctx.fetchImpl, await orgToken(ctx.fetchImpl, org, ctx.secrets, ctx.now, ctx.log), ctx.log);
    for (const { year, month } of months) {
      const started = Date.now();
      const path = `/organizations/${encodeURIComponent(org)}/settings/billing/usage`;
      const body = await client.get(`${path}?year=${year}&month=${month}`);
      // A month with no usage may have no list (`{}`); any other shape is a changed API.
      const items = listField<UsageItem>(body, "usageItems", SOURCE, path);
      // A line with no day cannot be stored under a day: counted, so the read is not complete.
      const d = datedRows(items, (it) => String(it.date).slice(0, 10));
      unreadable += d.unreadable;
      for (const item of d.dated) lines.push({ org, item });
      ctx.log({ event: "github_month_read", org, year, month, from: ctx.window.from, to: ctx.window.to, lines: items.length, unreadable: d.unreadable, ms: Date.now() - started });
    }
  }
  const day = (l: OrgLine) => String(l.item.date).slice(0, 10);
  const records = bucketRecords(GITHUB_USAGE, lines, day, (l) => `${day(l)}|${l.org}|${l.item.product}|${l.item.sku}|${l.item.repositoryName ?? ""}`);
  const first = months[0];
  const covered = { from: `${first.year}-${String(first.month).padStart(2, "0")}-01`, to: ctx.window.to };
  return { records, complete: [GITHUB_USAGE], covered, unreadable };
}

/** Raw usage lines -> facts for the window, with the current product map. No vendor call. */
function deriveGitHub(records: RawRecord[], ctx: DeriveContext<GitHubOptions>): CollectOutput {
  const out = emptyOutput();
  const products = Object.keys(ctx.options.products).length ? ctx.options.products : DEFAULT_PRODUCTS;
  for (const [org, lines] of groupBy(bucketRows<OrgLine>(records, GITHUB_USAGE), (l) => l.org)) {
    const items = lines.map((l) => l.item);
    const r = toFacts(org, items, products, ctx.window.from, ctx.window.to);
    append(out.facts, r.facts);
    out.unreadable += r.unreadable;
    ctx.log({ event: "github_derived", org, from: ctx.window.from, to: ctx.window.to, lines: items.length, facts: r.facts.length, skipped_products: r.skipped, invalid_amounts: r.invalidAmounts, unreadable: r.unreadable });
  }
  return out;
}

export const github: Connector<GitHubOptions> = {
  describe: {
    type: "github",
    vendor: "github",
    name: "GitHub billing",
    defaultCategory: "ci",
    costType: "metered",
    kinds: ["org", "repo", "sku"],
    // The app's two values, or the token. The deploy config names both: the token is the fallback.
    credentialSets: [["app_id_env", "private_key_env"], ["token_env"]],
    credentials: [
      { option: "app_id_env", what: "GitHub App id", scope: "app installed on the org with Organization permissions: Administration (read)", readOnly: true, required: false },
      { option: "private_key_env", what: "GitHub App private key (PEM)", scope: "same app", readOnly: true, required: false },
      { option: "token_env", what: "Token (fallback: fine-grained token of a bot account, org Administration read)", scope: "Administration: read on the org", readOnly: true, required: false },
    ],
    everyHours: 1,
    settleDays: 2,
    rereadDays: 7,
    // Billing lines can still change for 2 days.
    lookback: { days: 2 },
  },
  options: optionsSchema,
  serviceRefs: (o) => Object.entries(o.products).map(([product, id]) => ({ path: `products.${product}`, id })),
  fetch: fetchGitHub,
  derive: deriveGitHub,
  collect: viaRaw(fetchGitHub, deriveGitHub),
};
