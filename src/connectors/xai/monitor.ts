import { resolveOwner } from "../../ai-config.ts";
import { nextReset, startOfUtcMonth } from "../../forecast.ts";
import { DAY_MS, HOUR_MS } from "../../time.ts";
import type { Watch } from "../../types.ts";
import { keyLabel } from "../key-label.ts";
import { AmountCounter } from "../money.ts";
import type { MonitorContext, MonitorResult } from "../types.ts";
import { createdAtFrom, ownerFields, watch } from "../watch.ts";
import { keyDisabled, listKeys, pointTime, readBalance, readSpendingLimit, readUsage, teamId, xaiClient } from "./api.ts";

export const XAI_KEYS_URL = "https://console.x.ai/team/default/api-keys";
export const XAI_BILLING_URL = "https://console.x.ai/team/default/billing";
/** Hourly usage back this far at least: the 7 day window plus a day. */
const LOOKBACK_HOURS = 8 * 24;

/** What the xAI runway read uses of the monitor context. */
export type XaiMonitorContext = Pick<MonitorContext, "fetchImpl" | "apiKey" | "now" | "owners" | "log" | "sleep">;

/**
 * One watch per API key of the team (auto-discovered from GET /auth/teams/{teamId}/api-keys), with real 24 h and 7 day
 * spend from the usage API in hourly buckets by api_key_id, plus the prepaid balance (GET /prepaid/balance) and the
 * postpaid spending limit (GET /postpaid/spending-limits), both read from the API. The team comes from the management
 * key itself. Every read failing throws: the runner reports it as a failed provider.
 */
export async function collectXai(ctx: XaiMonitorContext): Promise<MonitorResult> {
  const started = Date.now();
  const { now, owners } = ctx;
  const client = xaiClient(ctx);
  const team = await teamId(client);
  const keys = await listKeys(client, team);

  const nowHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const monthStart = startOfUtcMonth(now).getTime();
  const start = Math.min(monthStart, nowHour - LOOKBACK_HOURS * HOUR_MS);
  const series = await readUsage(client, team, { start, end: nowHour + HOUR_MS, timeUnit: "TIME_UNIT_HOUR", groupBy: ["api_key_id"] });
  const balance = await readBalance(client, team);
  const limit = await readSpendingLimit(client, team);

  const money = new AmountCounter();
  const end = now.getTime();
  const spend = new Map<string, { d1: number; d7: number; hours: { startMs: number; usd: number }[] }>();
  const total = { d1: 0, d7: 0, mtd: 0 };
  let undated = 0;
  for (const s of series) {
    const id = typeof s.group?.[0] === "string" ? s.group[0] : "";
    for (const p of s.dataPoints ?? []) {
      const at = pointTime(p.timestamp);
      if (!Number.isFinite(at)) {
        undated++;
        continue;
      }
      if (at > end) continue;
      const usd = money.orZero(p.values?.[0]);
      if (at >= monthStart) total.mtd += usd;
      if (at < end - 7 * DAY_MS) continue;
      const inDay = at >= end - DAY_MS;
      total.d7 += usd;
      if (inDay) total.d1 += usd;
      if (!id) continue;
      const k = spend.get(id) ?? { d1: 0, d7: 0, hours: [] };
      k.d7 += usd;
      k.hours.push({ startMs: at, usd });
      if (inDay) k.d1 += usd;
      spend.set(id, k);
    }
  }

  const watches: Watch[] = keys.map((k) => {
    const s = spend.get(k.apiKeyId) ?? { d1: 0, d7: 0, hours: [] };
    // The API gives no time a key was disabled; a key past its expiry has that. Without one, the runner uses the time
    // highwater first saw the key disabled (disabled-keys.ts).
    const expires = k.expireTime ? Date.parse(k.expireTime) : NaN;
    const disabledAt = Number.isFinite(expires) && expires <= now.getTime() ? new Date(expires) : undefined;
    return watch({
      id: `xai#key#${k.apiKeyId}`,
      platform: "xai",
      kind: "key",
      name: keyLabel(k.name, k.redactedApiKey, k.apiKeyId),
      ref: k.apiKeyId,
      // A config rule or a person named by the key name. The creator is a user id, and the API lists no team members to name it.
      ...ownerFields(resolveOwner(owners, "xai", k.apiKeyId, k.name ?? k.apiKeyId, {})),
      spend24hUsd: s.d1,
      spend7dUsd: s.d7,
      disabled: keyDisabled(k, now),
      disabledAt,
      hourlySpend: s.hours,
      createdAt: createdAtFrom(k.createTime ? Date.parse(k.createTime) : NaN),
      source: "api",
      consoleUrl: XAI_KEYS_URL,
    });
  });

  watches.push(watch({ id: "xai#balance#team", platform: "xai", kind: "balance", name: "xAI prepaid balance", ref: "team", remainingUsd: balance, spend24hUsd: total.d1, spend7dUsd: total.d7, source: "api", consoleUrl: XAI_BILLING_URL }));
  if (limit != null) {
    watches.push(watch({
      id: "xai#org_limit#team",
      platform: "xai",
      kind: "org_limit",
      name: "xAI monthly spending limit",
      ref: "team",
      limitUsd: limit,
      remainingUsd: limit - total.mtd,
      spend24hUsd: total.d1,
      spend7dUsd: total.d7,
      resetAt: nextReset("monthly", now),
      resetLabel: "monthly",
      source: "api",
      consoleUrl: XAI_BILLING_URL,
      // Month to date counts all usage, prepaid-covered too: if prepaid credits pay part, this over-states use (the safe side).
      notes: ["month-to-date usage includes spend paid from prepaid credits"],
    }));
  }

  ctx.log?.({ event: "xai_read", keys: keys.length, series: series.length, watches: watches.length, spending_limit: limit != null, invalid_amounts: money.invalid, undated_points: undated, ms: Date.now() - started });
  return { watches, snapshots: [] };
}
