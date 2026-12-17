import { object, string } from "../../config/schema.ts";
import type { Connector } from "../types.ts";
import { aiOptions, type AiLimits } from "../ai-limits.ts";
import { collectOpenRouter } from "./monitor.ts";
import { collectOpenRouterSpend, deriveOpenRouterSpend, fetchOpenRouterSpend } from "./spend.ts";
import { historyCap } from "../history.ts";

const DEFAULT_SERVICE = "openrouter";

export interface OpenRouterOptions {
  /** The service its credit spend lands on. */
  service: string;
  auth: Record<string, string>;
  limits: AiLimits;
}

const optionsSchema = object({ ...aiOptions("openrouter", "management_key_env", "OPENROUTER_MANAGEMENT_KEY").shape, service: string({ default: DEFAULT_SERVICE }) });

/**
 * OpenRouter: credit spend per API key (flat list) with the model inside each key, from the analytics API (spend.ts);
 * credits and per-key limits for the AI key monitor (monitor.ts). Buying credits is payment, not spend.
 */
export const openrouter: Connector<OpenRouterOptions> = {
  describe: {
    type: "openrouter",
    vendor: "openrouter",
    name: "OpenRouter",
    defaultCategory: "ai-api",
    costType: "metered",
    kinds: ["key", "sku"],
    credentials: [{ option: "management_key_env", what: "Management key", scope: "read only: API keys, credits, activity and analytics", readOnly: true, required: true }],
    everyHours: 1,
    settleDays: 1,
    rereadDays: 7,
    // https://openrouter.ai/docs/api/api-reference/analytics/query-analytics-data : no documented history limit.
    history: historyCap("OpenRouter documents no history limit for analytics"),
    lookback: { days: 2 },
    onePerType: true,
    // Prepaid credits: a card top-up is the credits bought plus OpenRouter's fee (5.5%, at least $0.80).
    payments: { kind: "credits", feeRate: 0.055, feeMin: 0.8, tolerance: 0.002, graceDays: 3 },
  },
  options: optionsSchema as Connector<OpenRouterOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchOpenRouterSpend,
  derive: deriveOpenRouterSpend,
  collect: collectOpenRouterSpend,
  monitor: { run: collectOpenRouter },
};
