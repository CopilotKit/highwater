import { object, string } from "../../config/schema.ts";
import type { Connector } from "../types.ts";
import { aiOptions, type AiLimits } from "../ai-limits.ts";
import { collectAnthropic } from "./monitor.ts";
import { collectAnthropicSpend, deriveAnthropicSpend, fetchAnthropicSpend } from "./spend.ts";
import { vendorHistory } from "../history.ts";

const DEFAULT_SERVICE = "anthropic";

export interface AnthropicOptions {
  /** The service its API cost lands on. */
  service: string;
  auth: Record<string, string>;
  limits: AiLimits;
}

const optionsSchema = object({ ...aiOptions("anthropic", "admin_key_env", "ANTHROPIC_ADMIN_KEY").shape, service: string({ default: DEFAULT_SERVICE }) });

/**
 * Anthropic: API cost per API key (flat list) and model inside each key from the Admin API (see spend.ts), and one runway
 * watch per API key with 24 h and 7 day cost (monitor.ts). claude.ai seat plans are not in the Admin API: they stay card charges.
 */
export const anthropic: Connector<AnthropicOptions> = {
  describe: {
    type: "anthropic",
    vendor: "anthropic",
    name: "Anthropic",
    defaultCategory: "ai-api",
    costType: "metered",
    kinds: ["key", "sku"],
    credentials: [{ option: "admin_key_env", what: "Admin API key (sk-ant-admin...)", scope: "Admin API: usage and cost analytics, API key and user lists (read only by use)", readOnly: false, required: true }],
    everyHours: 1,
    // Cost data lands within 4 hours and can be revised for a day or more.
    settleDays: 2,
    rereadDays: 7,
    lookback: { days: 2 },
    // https://docs.anthropic.com/en/api/usage-cost-api : the analytics API serves starting_at on or after 2026-01-01 and
    // within the last 365 days.
    history: vendorHistory(364),
    onePerType: true,
  },
  options: optionsSchema as Connector<AnthropicOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchAnthropicSpend,
  derive: deriveAnthropicSpend,
  collect: collectAnthropicSpend,
  monitor: { run: collectAnthropic },
};
