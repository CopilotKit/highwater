import type { MonitorContext, MonitorResult } from "../types.ts";
import { watch } from "../watch.ts";
import { elevenlabsClient, readSubscription, subscriptionRead } from "./api.ts";

export const ELEVENLABS_USAGE_URL = "https://elevenlabs.io/app/subscription";

/** What the ElevenLabs runway read uses of the monitor context. */
export type ElevenLabsMonitorContext = Pick<MonitorContext, "fetchImpl" | "apiKey" | "now" | "log" | "sleep">;

const money = (n: number, currency: string) => (currency === "USD" ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${currency}`);
const PERIOD_LABEL: Record<string, string> = { monthly_period: "monthly", "3_month_period": "every 3 months", "6_month_period": "every 6 months", annual_period: "yearly" };

/**
 * One workspace-level watch of credits used against the plan's limit, from GET /v1/user/subscription. Key listing
 * (service accounts) needs a multi-seat plan and its keys carry no creation time or spend, so the workspace is the one
 * watch. The limit is the plan's credits plus a capped overage (`max_credit_limit_extension` > 0), which blocks
 * requests when used up; with overage off (0) the plan's credits block; with uncapped overage ("unlimited") passing
 * the plan's credits bills overage with no end: an alert-only limit, flagged in the notes. Amounts are credits
 * (`unit`), not dollars, so the watch has no spend figures: no spike or runway rule reads credits as dollars.
 */
export async function collectElevenLabs(ctx: ElevenLabsMonitorContext): Promise<MonitorResult> {
  const started = Date.now();
  const s = subscriptionRead(await readSubscription(elevenlabsClient(ctx)));
  const cap = s.overageCap;
  const limit = s.creditLimit + (typeof cap === "number" ? cap : 0);
  const notes = [
    ...(cap === "unlimited" ? ["overage is uncapped: credits past the plan limit are billed with no cap"] : []),
    ...(typeof cap === "number" ? [`limit includes ${cap.toLocaleString("en-US")} overage credits (the cap)`] : []),
    ...(s.overage != null && s.overage > 0 ? [`overage so far ${money(s.overage, s.currency)} this period`] : []),
    ...(s.nextInvoice != null ? [`next invoice ${money(s.nextInvoice, s.currency)}`] : []),
    ...(s.status && !["active", "trialing", "free"].includes(s.status) ? [`subscription status: ${s.status}`] : []),
  ];
  const w = watch({
    id: "elevenlabs#key#workspace",
    platform: "elevenlabs",
    kind: "key",
    name: "ElevenLabs workspace credits",
    ref: "workspace",
    limitUsd: limit,
    remainingUsd: limit - s.creditsUsed,
    resetAt: s.resetAt,
    resetLabel: s.resetAt ? PERIOD_LABEL[s.refreshPeriod ?? ""] ?? s.refreshPeriod ?? "period" : null,
    enforced: cap !== "unlimited",
    // A disabled free account fails every request.
    disabled: s.status === "free_disabled",
    source: "api",
    consoleUrl: ELEVENLABS_USAGE_URL,
    notes,
    unit: "credits",
  });
  ctx.log?.({ event: "elevenlabs_read", credits_used: s.creditsUsed, credit_limit: s.creditLimit, overage_cap: cap, overage: s.overage, next_invoice: s.nextInvoice, status: s.status, ms: Date.now() - started });
  return { watches: [w], snapshots: [] };
}
