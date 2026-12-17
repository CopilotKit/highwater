import { resolveOwner } from "../../ai-config.ts";
import { nextReset, startOfUtcDay, startOfUtcMonth, windowSum, type DayBucket } from "../../forecast.ts";
import { DAY_MS, isoDay } from "../../time.ts";
import type { Watch } from "../../types.ts";
import { AmountCounter } from "../money.ts";
import type { MonitorContext, MonitorResult } from "../types.ts";
import { createdAtFrom, ownerFields, watch } from "../watch.ts";
import { listAll, openaiClient, readCosts, readSpendLimit, type OpenAIKey, type OpenAIProject, type SpendLimit, type SpendLimitRead } from "./api.ts";

const MAX_LOOKBACK_DAYS = 180;
export const OPENAI_LIMITS_URL = "https://platform.openai.com/settings/organization/limits";
export const OPENAI_BILLING_URL = "https://platform.openai.com/settings/organization/billing/overview";
export const OPENAI_KEYS_URL = "https://platform.openai.com/api-keys";

/** What the OpenAI runway read uses of the monitor context. */
export type OpenAIMonitorContext = Pick<MonitorContext, "fetchImpl" | "apiKey" | "now" | "owners" | "limits" | "log" | "sleep">;

/** A cost result with its amount already parsed (once per read, so bad amounts are counted once). */
interface Cost {
  usd: number;
  api_key_id: string | null;
  project_id: string | null;
}

interface Bucket {
  start: Date;
  results: Cost[];
}

/** Sum daily buckets for results that pass `match`. */
function bucketsFor(raw: Bucket[], match: (r: Cost) => boolean): DayBucket[] {
  return raw.map((b) => ({ start: b.start, value: b.results.filter(match).reduce((s, r) => s + r.usd, 0) }));
}

function spendStats(b: DayBucket[], now: Date) {
  return {
    spend24h: windowSum(b, new Date(now.getTime() - DAY_MS), now),
    spend7d: windowSum(b, new Date(now.getTime() - 7 * DAY_MS), now),
    mtd: windowSum(b, startOfUtcMonth(now), now),
  };
}

/**
 * Key, project and org hard spend limits (all read from the Admin API) and the prepaid balance estimate (the one
 * hand-kept value: no Admin API endpoint reads the credit balance), from one cost read.
 */
export async function collectOpenAI(ctx: OpenAIMonitorContext): Promise<MonitorResult> {
  const started = Date.now();
  const { now, limits, owners } = ctx;
  const client = openaiClient(ctx);
  const watches: Watch[] = [];

  const balance = limits.balance;
  const earliest = Math.min(
    startOfUtcMonth(now).getTime(),
    startOfUtcDay(new Date(now.getTime() - 8 * DAY_MS)).getTime(),
    balance ? startOfUtcDay(balance.asOf).getTime() : Infinity,
  );
  const start = new Date(Math.max(earliest, now.getTime() - MAX_LOOKBACK_DAYS * DAY_MS));
  // Costs are read back at most MAX_LOOKBACK_DAYS: an older balance as_of misses the costs before `start`.
  const balanceBeyondLookback = balance != null && balance.asOf.getTime() < start.getTime();

  const projects = (await listAll<OpenAIProject>(client, "/projects")).filter((p) => !p.archived_at && p.status !== "archived");
  const money = new AmountCounter();
  const read = { pages: 0 };
  const costs = await readCosts(client, Math.floor(start.getTime() / 1000), null, ["api_key_id", "project_id"], read);
  const raw: Bucket[] = costs.map((b) => ({
    start: new Date(b.start_time * 1000),
    results: (b.results ?? []).map((r) => ({ usd: money.orZero(r.amount?.value), api_key_id: r.api_key_id ?? null, project_id: r.project_id ?? null })),
  }));
  const monthEnd = nextReset("monthly", now);
  let keyCount = 0;
  const unreadable: { scope: string; status: number }[] = [];
  const limitOf = (scope: string, r: SpendLimitRead): SpendLimit | null => {
    if ("unreadable" in r) {
      unreadable.push({ scope, status: r.unreadable });
      return null;
    }
    return r.limit;
  };
  const projectLimits: { project: OpenAIProject; limit: SpendLimit }[] = [];

  for (const p of projects) {
    const keys = await listAll<OpenAIKey>(client, `/projects/${encodeURIComponent(p.id)}/api_keys`);
    keyCount += keys.length;
    const pl = limitOf("project", await readSpendLimit(client, `/projects/${encodeURIComponent(p.id)}/spend_limit`));
    if (pl) projectLimits.push({ project: p, limit: pl });
    for (const k of keys) {
      const s = spendStats(bucketsFor(raw, (r) => r.api_key_id === k.id), now);
      const email = k.owner?.type === "user" ? k.owner.user?.email ?? null : null;
      const label = k.owner?.type === "service_account" ? `service account in ${p.name}` : null;
      const o = resolveOwner(owners, "openai", k.id, k.name, { email, label });
      const cents = k.spend_limit?.threshold_amount;
      const limit = cents != null && cents > 0 ? cents / 100 : null;
      watches.push(watch({
        id: `openai#key#${k.id}`,
        platform: "openai",
        kind: "key",
        name: `${k.name || k.id} (${p.name})`,
        ref: k.id,
        ...ownerFields(o),
        project: p.name,
        limitUsd: limit,
        remainingUsd: limit != null ? limit - s.mtd : null,
        spend24hUsd: s.spend24h,
        spend7dUsd: s.spend7d,
        resetAt: limit != null ? monthEnd : null,
        resetLabel: limit != null ? "monthly" : null,
        enforced: k.spend_limit?.enforcement?.status === "enforcing",
        createdAt: createdAtFrom(k.created_at * 1000),
        source: "api",
        consoleUrl: OPENAI_KEYS_URL,
      }));
    }
  }

  const org = spendStats(bucketsFor(raw, () => true), now);
  const monthly = (monthlyUsd: number, mtd: number) => ({ limitUsd: monthlyUsd, remainingUsd: monthlyUsd - mtd, resetAt: monthEnd, resetLabel: "monthly", source: "api" as const, consoleUrl: OPENAI_LIMITS_URL });

  for (const { project: p, limit: pl } of projectLimits) {
    const s = spendStats(bucketsFor(raw, (r) => r.project_id === p.id), now);
    watches.push(watch({ id: `openai#project_limit#${p.id}`, platform: "openai", kind: "project_limit", name: `Project budget: ${p.name}`, ref: p.id, project: p.name, ...monthly(pl.monthlyUsd, s.mtd), spend24hUsd: s.spend24h, spend7dUsd: s.spend7d, enforced: pl.enforced }));
  }

  const ol = limitOf("organization", await readSpendLimit(client, "/spend_limit"));
  if (ol) {
    watches.push(watch({ id: "openai#org_limit#org", platform: "openai", kind: "org_limit", name: "OpenAI org monthly limit", ref: "org", ...monthly(ol.monthlyUsd, org.mtd), spend24hUsd: org.spend24h, spend7dUsd: org.spend7d, enforced: ol.enforced }));
  }

  if (balance) {
    const since = windowSum(bucketsFor(raw, () => true), balance.asOf, now);
    watches.push(watch({
      id: "openai#balance#account",
      platform: "openai",
      kind: "balance",
      name: "OpenAI prepaid balance (estimate)",
      ref: "account",
      remainingUsd: balance.amountUsd - since,
      spend24hUsd: org.spend24h,
      spend7dUsd: org.spend7d,
      source: "config",
      consoleUrl: OPENAI_BILLING_URL,
      notes: [
        `estimate: $${balance.amountUsd} on ${isoDay(balance.asOf)} minus API costs since`,
        ...(balanceBeyondLookback ? [`costs before ${isoDay(start)} are not counted (as_of is more than ${MAX_LOOKBACK_DAYS} days ago), so this is too high: update limits.balance`] : []),
      ],
    }));
  }

  for (const u of unreadable) ctx.log?.({ event: "openai_spend_limit_unreadable", scope: u.scope, status: u.status });
  ctx.log?.({ event: "openai_read", projects: projects.length, keys: keyCount, cost_pages: read.pages, watches: watches.length, project_limits: projectLimits.length, org_limit: ol != null, spend_limits_unreadable: unreadable.length, invalid_amounts: money.invalid, balance_beyond_lookback: balanceBeyondLookback, ms: Date.now() - started });
  return { watches, snapshots: [] };
}
