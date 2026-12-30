import { envName, object, optional, record, string } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { listField, paginate } from "../../http.ts";
import { addDays } from "../../time.ts";
import type { LogFn } from "../../types.ts";
import { derived, fact, isDay } from "../facts.ts";
import { readSpans } from "../read-loop.ts";
import { AmountCounter, parseAmount } from "../money.ts";
import { append, bucketRecords, bucketRows, entityRecords, groupBy, payloads, viaRaw } from "../raw.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FactKind, type FetchOutput, type RawRecord } from "../types.ts";
import { vendorHistory } from "../history.ts";

export interface AwsOptions {
  /** Service id the facts belong to. */
  service: string;
  region: string;
  /** Optional names for linked accounts: account id -> name. */
  accounts: Record<string, string>;
  auth: { access_key_id_env: string | null; secret_access_key_env: string | null; session_token_env: string | null };
}

const DEFAULT_SERVICE = "aws";
const SOURCE = "aws";
/**
 * A guard against a runaway cursor, not a budget: a 13-month daily read of one busy account is ~100 pages (each a paid
 * request). Incremental reads are a page or two.
 */
const MAX_PAGES = 1000;

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  region: string({ default: "us-east-1" }),
  accounts: record(string()),
  auth: object({ access_key_id_env: optional(envName()), secret_access_key_env: optional(envName()), session_token_env: optional(envName()) }),
});

/** The parts of a GetCostAndUsage response we read. */
export interface CeResponse {
  ResultsByTime?: {
    TimePeriod?: { Start?: string };
    Estimated?: boolean;
    Groups?: { Keys?: string[]; Metrics?: Record<string, { Amount?: string; Unit?: string }> }[];
  }[];
  DimensionValueAttributes?: { Value?: string; Attributes?: Record<string, string> }[];
  NextPageToken?: string;
}

export interface CeRequest {
  TimePeriod: { Start: string; End: string };
  Granularity: "DAILY";
  Metrics: string[];
  GroupBy: { Type: "DIMENSION"; Key: string }[];
  Filter: unknown;
  NextPageToken?: string;
}

/** Usage of one linked account, grouped by AWS service and usage type (Cost Explorer allows two group-bys a call). */
export interface AccountDetail {
  account: string;
  pages: CeResponse[];
}

export type CeSend = (req: CeRequest) => Promise<CeResponse>;

const SPECIAL = ["Credit", "Refund", "Tax"];
const KIND: Record<string, FactKind> = { Credit: "credit", Refund: "refund", Tax: "tax" };


function accountName(id: string, o: AwsOptions, attrs: Map<string, string>): string {
  return o.accounts[id] ?? attrs.get(id) ?? id;
}

/** Linked accounts with any usage in account-by-service pages (the accounts whose usage types are read next). */
export function accountsIn(pages: CeResponse[]): string[] {
  const out = new Set<string>();
  for (const p of pages) for (const day of p.ResultsByTime ?? []) for (const g of day.Groups ?? []) if (g.Keys?.[0]) out.add(g.Keys[0]);
  return [...out].sort();
}

/**
 * Usage rows -> facts at account > AWS service > usage type (e.g. "USE1-BoxUsage:m7i.large"). `names` are the
 * account-by-service pages, read only for the account names Cost Explorer attaches; `detail` holds each account's
 * rows grouped by service and usage type. List price = UnblendedCost; net = NetUnblendedCost (after discounts).
 * Credits, refunds and tax (grouped by account and record type) are separate facts of their own kind. A group
 * with a missing or non-numeric amount is not stored (never as $0): it is counted in `money.invalid`.
 */
export function toAwsFacts(names: CeResponse[], detail: AccountDetail[], special: CeResponse[], o: AwsOptions, money: AmountCounter = new AmountCounter()): FactInput[] {
  const amount = (m: Record<string, { Amount?: string }> | undefined, k: string) => money.read(m?.[k]?.Amount);
  const attrs = new Map<string, string>();
  for (const r of [...names, ...special]) for (const a of r.DimensionValueAttributes ?? []) if (a.Value && a.Attributes?.description) attrs.set(a.Value, a.Attributes.description);
  const facts: FactInput[] = [];
  for (const { account: acct, page } of detail.flatMap((d) => d.pages.map((page) => ({ account: d.account, page })))) {
    for (const day of page.ResultsByTime ?? []) {
      const date = day.TimePeriod?.Start?.slice(0, 10);
      if (!date) continue;
      for (const g of day.Groups ?? []) {
        const [svc, usageType] = g.Keys ?? [];
        const list = amount(g.Metrics, "UnblendedCost");
        const net = amount(g.Metrics, "NetUnblendedCost");
        if (list == null || net == null || !svc || !usageType || (list === 0 && net === 0)) continue;
        const unit = g.Metrics?.UsageQuantity?.Unit ?? null;
        const qty = unit ? parseAmount(g.Metrics?.UsageQuantity?.Amount) : null;
        const path: ContributorRef[] = [
          { kind: "account", id: acct, name: accountName(acct, o, attrs) },
          { kind: "sku", id: svc, name: svc },
          // "other": checked services (sku) stay the AWS services, not each usage type.
          { kind: "other", id: usageType, name: usageType },
        ];
        facts.push(fact({ service: o.service, date, path, list, discount: list - net, net, currency: g.Metrics?.UnblendedCost?.Unit ?? "USD", quantity: qty, unit: qty == null ? null : unit }));
      }
    }
  }
  for (const page of special) {
    for (const day of page.ResultsByTime ?? []) {
      const date = day.TimePeriod?.Start?.slice(0, 10);
      if (!date) continue;
      for (const g of day.Groups ?? []) {
        const [acct, rt] = g.Keys ?? [];
        const kind = KIND[rt ?? ""];
        const v = amount(g.Metrics, "UnblendedCost");
        if (v == null || !acct || !kind || v === 0) continue;
        facts.push(fact({ service: o.service, date, kind, path: [{ kind: "account", id: acct, name: accountName(acct, o, attrs) }], net: v, currency: g.Metrics?.UnblendedCost?.Unit ?? "USD" }));
      }
    }
  }
  return facts;
}

function pages(send: CeSend, req: CeRequest, what: string, log: LogFn): Promise<CeResponse[]> {
  return paginate<CeResponse, string>({ source: SOURCE, what, maxPages: MAX_PAGES, log }, async (token) => {
    const r = await send({ ...req, ...(token ? { NextPageToken: token } : {}) });
    // Every Cost Explorer answer has ResultsByTime: without it the read would look like no spend.
    listField(r, "ResultsByTime", SOURCE, what);
    return { items: [r], next: r.NextPageToken || null };
  });
}

/** Raw record kinds (raw store): Cost Explorer groups by day and dimensions, and account names by account id. */
export const AWS_KINDS = { service: "aws.service", usage: "aws.usage", special: "aws.special", account: "aws.account" } as const;

/** One stored Cost Explorer group: its day, the linked account it was read for (usage types), and the group as sent. */
interface DayGroup {
  day: string;
  account?: string;
  group: NonNullable<NonNullable<CeResponse["ResultsByTime"]>[number]["Groups"]>[number];
}

/** A group with the query it came from (it decides its raw kind). */
interface KindGroup {
  kind: "service" | "usage" | "special";
  g: DayGroup;
}

/** Every group of some pages, with its day ("" when the day has no start date: counted unreadable by the read loop). */
function groupsOf(pages: CeResponse[], kind: KindGroup["kind"], account?: string): KindGroup[] {
  const out: KindGroup[] = [];
  for (const p of pages) for (const d of p.ResultsByTime ?? []) for (const group of d.Groups ?? []) out.push({ kind, g: { day: d.TimePeriod?.Start?.slice(0, 10) ?? "", ...(account ? { account } : {}), group } });
  return out;
}

/** Pages rebuilt from stored groups, one day per ResultsByTime entry, so toAwsFacts reads them as Cost Explorer sent them. */
function pagesOf(groups: DayGroup[]): CeResponse[] {
  const byDay = groupBy(groups, (g) => g.day);
  return [{ ResultsByTime: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, gs]) => ({ TimePeriod: { Start: day }, Groups: gs.map((g) => g.group) })) }];
}

const keysOf = (g: DayGroup) => (g.group.Keys ?? []).join("|");

/**
 * The vendor read for the window, one span through the shared read loop: account by service (which accounts had usage,
 * and their names), each account's service by usage type, and credits, refunds and tax. Every call is a paid Cost
 * Explorer request ($0.01). The sender is the AWS SDK (SigV4 signing, its own retries), paged by the shared pager.
 */
export function fetchWith(send: CeSend) {
  return async (ctx: CollectContext<AwsOptions>): Promise<FetchOutput> => {
    const start = ctx.window.from;
    const end = addDays(ctx.window.to, 1);
    const notSpecial = { Not: { Dimensions: { Key: "RECORD_TYPE", Values: SPECIAL } } };
    let calls = 0;
    let attrs: NonNullable<CeResponse["DimensionValueAttributes"]> = [];
    const of = (rows: KindGroup[], kind: KindGroup["kind"]) => rows.filter((r) => r.kind === kind).map((r) => r.g);
    return readSpans<KindGroup>(ctx, {
      source: SOURCE,
      kind: AWS_KINDS.service,
      kinds: [AWS_KINDS.usage, AWS_KINDS.special],
      spans: [{ from: ctx.window.from, to: ctx.window.to }],
      read: async () => {
        const base = { TimePeriod: { Start: start, End: end }, Granularity: "DAILY" as const };
        const usage = await pages(send, {
          ...base,
          Metrics: ["UnblendedCost", "NetUnblendedCost"],
          GroupBy: [
            { Type: "DIMENSION", Key: "LINKED_ACCOUNT" },
            { Type: "DIMENSION", Key: "SERVICE" },
          ],
          Filter: notSpecial,
        }, "GetCostAndUsage usage", ctx.log);
        const rows = groupsOf(usage, "service");
        calls += usage.length;
        for (const account of accountsIn(usage)) {
          const t0 = Date.now();
          const p = await pages(send, {
            ...base,
            Metrics: ["UnblendedCost", "NetUnblendedCost", "UsageQuantity"],
            GroupBy: [
              { Type: "DIMENSION", Key: "SERVICE" },
              { Type: "DIMENSION", Key: "USAGE_TYPE" },
            ],
            Filter: { And: [notSpecial, { Dimensions: { Key: "LINKED_ACCOUNT", Values: [account] } }] },
          }, `GetCostAndUsage usage types ${account}`, ctx.log);
          const g = groupsOf(p, "usage", account);
          append(rows, g);
          calls += p.length;
          ctx.log({ event: "aws_account_read", account, start, end, calls: p.length, groups: g.filter((x) => isDay(x.g.day)).length, ms: Date.now() - t0 });
        }
        const special = await pages(send, {
          ...base,
          Metrics: ["UnblendedCost"],
          GroupBy: [
            { Type: "DIMENSION", Key: "LINKED_ACCOUNT" },
            { Type: "DIMENSION", Key: "RECORD_TYPE" },
          ],
          Filter: { Dimensions: { Key: "RECORD_TYPE", Values: SPECIAL } },
        }, "GetCostAndUsage credits", ctx.log);
        calls += special.length;
        append(rows, groupsOf(special, "special"));
        attrs = [...usage, ...special].flatMap((r) => r.DimensionValueAttributes ?? []).filter((a) => a.Value);
        return { rows, log: { calls } };
      },
      dayOf: (r) => r.g.day,
      records: (rows) => [
        ...bucketRecords(AWS_KINDS.service, of(rows, "service"), (g) => g.day, (g) => `${g.day}|${keysOf(g)}`),
        ...bucketRecords(AWS_KINDS.usage, of(rows, "usage"), (g) => g.day, (g) => `${g.day}|${g.account}|${keysOf(g)}`),
        ...bucketRecords(AWS_KINDS.special, of(rows, "special"), (g) => g.day, (g) => `${g.day}|${keysOf(g)}`),
        // Account names (metadata), from the pages' dimension attributes.
        ...entityRecords(AWS_KINDS.account, attrs, (a) => String(a.Value)),
      ],
      log: (rows) => ({ start, end, accounts: new Set(of(rows, "usage").map((g) => g.account)).size, calls }),
    });
  };
}

/** Stored Cost Explorer groups -> facts (toAwsFacts on pages rebuilt from them). No vendor call. */
export function deriveAws(records: RawRecord[], ctx: DeriveContext<AwsOptions>): CollectOutput {
  const money = new AmountCounter();
  const names: CeResponse[] = [{ ResultsByTime: [], DimensionValueAttributes: payloads<NonNullable<CeResponse["DimensionValueAttributes"]>[number]>(records, AWS_KINDS.account) }];
  const byAccount = groupBy(bucketRows<DayGroup>(records, AWS_KINDS.usage), (g) => g.account ?? "");
  const detail: AccountDetail[] = [...byAccount.entries()].map(([account, groups]) => ({ account, pages: pagesOf(groups) }));
  const special = pagesOf(bucketRows<DayGroup>(records, AWS_KINDS.special));
  const facts = toAwsFacts(names, detail, special, ctx.options, money).filter((f) => f.date >= ctx.window.from && f.date <= ctx.window.to);
  return derived(ctx, "aws_derived", { facts, unreadable: money.invalid }, { accounts: detail.length, invalid_amounts: money.invalid });
}

/** One collect with a given sender (tests pass a fake): fetch, then derive, with no store between. */
export function collectWith(ctx: CollectContext<AwsOptions>, send: CeSend): Promise<CollectOutput> {
  return viaRaw(fetchWith(send), deriveAws)(ctx);
}

async function fetchAws(ctx: CollectContext<AwsOptions>): Promise<FetchOutput> {
  // The AWS SDK is loaded only here, so the rest of the engine never imports it.
  const { CostExplorerClient, GetCostAndUsageCommand } = await import("@aws-sdk/client-cost-explorer");
  const s = ctx.secrets;
  // Half a key pair is a mistake: never fall back to the default chain (another identity) because of it.
  if (Boolean(s.access_key_id_env) !== Boolean(s.secret_access_key_env)) {
    throw new ConnectorError("aws-cost-explorer: only one of the access key id and secret access key is set; set both, or neither for the default credential chain");
  }
  const client = new CostExplorerClient({
    region: ctx.options.region,
    // Explicit keys when the config names them; otherwise the SDK's default chain (a role, or AWS_PROFILE locally).
    ...(s.access_key_id_env && s.secret_access_key_env
      ? { credentials: { accessKeyId: s.access_key_id_env, secretAccessKey: s.secret_access_key_env, ...(s.session_token_env ? { sessionToken: s.session_token_env } : {}) } }
      : {}),
  });
  try {
    return await fetchWith((req) => client.send(new GetCostAndUsageCommand(req as ConstructorParameters<typeof GetCostAndUsageCommand>[0])) as Promise<CeResponse>)(ctx);
  } finally {
    client.destroy();
  }
}

export const awsCostExplorer: Connector<AwsOptions> = {
  describe: {
    type: "aws-cost-explorer",
    vendor: "aws",
    name: "AWS Cost Explorer",
    defaultCategory: "cloud",
    costType: "metered",
    kinds: ["account", "sku", "other"],
    // No keys (the SDK default chain: a role, or AWS_PROFILE locally) or both keys of a pair.
    credentialSets: [[], ["access_key_id_env", "secret_access_key_env"]],
    credentials: [
      { option: "access_key_id_env", what: "Access key id of a read-only identity in the payer account", scope: "ce:GetCostAndUsage only", readOnly: true, required: false },
      { option: "secret_access_key_env", what: "Its secret access key", scope: "same identity", readOnly: true, required: false },
      { option: "session_token_env", what: "Session token (temporary credentials only)", scope: "same identity", readOnly: true, required: false },
    ],
    everyHours: 6,
    settleDays: 3,
    rereadDays: 7,
    // Days revise for ~3 days, and Cost Explorer restates the month to date until the month closes (by the 5th).
    lookback: { days: 3, monthClose: 5 },
    // https://docs.aws.amazon.com/cost-management/latest/userguide/ce-what-is.html : daily data for the last 14 months
    // by default (multi-year data is monthly only).
    history: vendorHistory(420),
    // GetCostAndUsage with DAILY granularity from Start to End: each stored group is one day's.
    readsByDay: true,
  },
  options: optionsSchema,
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchAws,
  derive: deriveAws,
  collect: viaRaw(fetchAws, deriveAws),
};
