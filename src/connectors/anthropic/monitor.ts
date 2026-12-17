import { resolveOwner, type OwnersConfig, type ResolvedOwner } from "../../ai-config.ts";
import { errorDetail, safeError } from "../../errors.ts";
import { DAY_MS, HOUR_MS } from "../../time.ts";
import type { Watch } from "../../types.ts";
import type { VendorClient } from "../client.ts";
import { AmountCounter } from "../money.ts";
import type { MonitorContext, MonitorResult } from "../types.ts";
import { createdAtFrom, ownerFields, watch } from "../watch.ts";
import { adminClient, keyName, listAll, readCostRows, type AnthropicApiKey } from "./spend.ts";

export const ANTHROPIC_KEYS_URL = "https://platform.claude.com/settings/keys";
/** Hourly cost back this far: 7 days, plus a day for the export's lag (data_refreshed_at, typically about 4 h). */
const LOOKBACK_HOURS = 8 * 24;
/** A lag past this is noted on each watch: its 24 h and 7 day figures end at the export's watermark, not now. */
const NOTE_LAG_HOURS = 2;

/** What the Anthropic runway read uses of the monitor context. */
export type AnthropicMonitorContext = Pick<MonitorContext, "fetchImpl" | "apiKey" | "now" | "owners" | "log" | "sleep">;

/** GET /v1/organizations/users item. */
interface AnthropicUser {
  id: string;
  email?: string | null;
  name?: string | null;
}

/**
 * The organization users by id, to name who created each key. Read only when a key was made by a user. A failed read is
 * logged and leaves creators unnamed (as OpenRouter's members read): owner names are not worth failing the runway read for.
 */
async function usersById(client: VendorClient, keys: AnthropicApiKey[], log: AnthropicMonitorContext["log"]): Promise<Map<string, AnthropicUser>> {
  const out = new Map<string, AnthropicUser>();
  if (!keys.some((k) => k.created_by?.type === "user")) return out;
  try {
    for (const u of await listAll<AnthropicUser>(client, "/users", {})) out.set(u.id, u);
  } catch (e) {
    log?.({ event: "anthropic_users_unavailable", error: safeError(e), ...errorDetail(e) });
  }
  return out;
}

/** Who owns a key: a config rule or a configured person first (resolveOwner), else the user who created it, by email. */
function keyOwner(owners: OwnersConfig, k: AnthropicApiKey, users: Map<string, AnthropicUser>): ResolvedOwner {
  const c = k.created_by;
  const email = c?.type === "user" ? users.get(c.id)?.email ?? null : null;
  return resolveOwner(owners, "anthropic", k.id, k.name, { email, label: c?.type === "service_account" ? "service account" : null });
}

/**
 * One watch per API key (auto-discovered from GET /api_keys; archived keys skipped), with real 24 h and trailing 7 day
 * cost from GET /analytics/cost in hourly buckets by api_key_id. The windows end at the export's watermark
 * (data_refreshed_at), so a lagging export is never read as a quiet day. Console org and workspace spend limits and the
 * prepaid balance are not readable over the Admin API (the Spend Limits API is Claude Enterprise only), so no limit,
 * runway or balance watch: the key watches carry the spike and disabled-key checks.
 */
export async function collectAnthropic(ctx: AnthropicMonitorContext): Promise<MonitorResult> {
  const started = Date.now();
  const { now, owners } = ctx;
  const client = adminClient(ctx);
  const keys = (await listAll<AnthropicApiKey>(client, "/api_keys", {})).filter((k) => k.status !== "archived");
  const users = await usersById(client, keys, ctx.log);

  const nowHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const { rows, refreshedAt } = await readCostRows(client, {
    startingAt: new Date(nowHour - LOOKBACK_HOURS * HOUR_MS).toISOString(),
    endingAt: new Date(nowHour + HOUR_MS).toISOString(),
    width: "1h",
    groupBy: ["api_key_id"],
  });
  const watermark = refreshedAt ? Date.parse(refreshedAt) : NaN;
  const end = Number.isFinite(watermark) ? Math.min(watermark, now.getTime()) : now.getTime();
  const lagHours = (now.getTime() - end) / HOUR_MS;

  const money = new AmountCounter();
  const spend = new Map<string, { d1: number; d7: number; hours: { startMs: number; usd: number }[] }>();
  for (const r of rows) {
    const id = r.group?.api_key_id;
    const at = r.starting_at ? Date.parse(r.starting_at) : NaN;
    if (!id || !Number.isFinite(at) || at >= end || at < end - 7 * DAY_MS) continue;
    const usd = money.orZero(r.cost?.amount) / 100;
    const s = spend.get(id) ?? { d1: 0, d7: 0, hours: [] };
    s.d7 += usd;
    s.hours.push({ startMs: at, usd });
    if (at >= end - DAY_MS) s.d1 += usd;
    spend.set(id, s);
  }

  const notes = lagHours >= NOTE_LAG_HOURS ? [`cost data lags about ${Math.round(lagHours)} h: 24 h and 7 day spend end there`] : [];
  const watches: Watch[] = keys.map((k) => {
    const s = spend.get(k.id) ?? { d1: 0, d7: 0, hours: [] };
    // The API gives no time a key was made inactive; an expired key has its expiry. Without one, the runner uses the
    // time highwater first saw the key disabled (disabled-keys.ts).
    const expiresAt = k.status === "expired" && k.expires_at ? Date.parse(k.expires_at) : NaN;
    const disabledAt = Number.isFinite(expiresAt) && expiresAt <= now.getTime() ? new Date(expiresAt) : undefined;
    return watch({
      id: `anthropic#key#${k.id}`,
      platform: "anthropic",
      kind: "key",
      name: keyName(k.id, k),
      ref: k.id,
      ...ownerFields(keyOwner(owners, k, users)),
      spend24hUsd: s.d1,
      spend7dUsd: s.d7,
      // An inactive or expired key fails every request: like a disabled OpenRouter key, it matters only if it still spends.
      disabled: k.status === "inactive" || k.status === "expired",
      disabledAt,
      hourlySpend: s.hours,
      createdAt: createdAtFrom(k.created_at ? Date.parse(k.created_at) : NaN),
      source: "api",
      consoleUrl: ANTHROPIC_KEYS_URL,
      notes,
    });
  });

  ctx.log?.({ event: "anthropic_read", keys: keys.length, cost_rows: rows.length, watches: watches.length, invalid_amounts: money.invalid, lag_h: Math.round(lagHours * 10) / 10, ms: Date.now() - started });
  return { watches, snapshots: [] };
}
