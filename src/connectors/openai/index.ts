import { string, object } from "../../config/schema.ts";
import type { Connector } from "../types.ts";
import { aiOptions, type AiLimits } from "../ai-limits.ts";
import { collectOpenAI } from "./monitor.ts";
import { collectOpenAISpend, deriveOpenAISpend, fetchOpenAISpend } from "./spend.ts";
import { vendorHistory } from "../history.ts";

const DEFAULT_SERVICE = "openai";

export interface OpenAIOptions {
  /** The service its API cost lands on. */
  service: string;
  auth: Record<string, string>;
  limits: AiLimits;
}

const optionsSchema = object({ ...aiOptions("openai", "admin_key_env", "OPENAI_ADMIN_KEY").shape, service: string({ default: DEFAULT_SERVICE }) });

/**
 * OpenAI: API cost per API key (flat list), with model and line item inside each key, from the Admin API (spend.ts);
 * key limits, project budgets and balance runway for the AI key monitor (monitor.ts). ChatGPT seats are not in
 * the Admin API: they stay card charges.
 */
export const openai: Connector<OpenAIOptions> = {
  describe: {
    type: "openai",
    vendor: "openai",
    name: "OpenAI",
    defaultCategory: "ai-api",
    costType: "metered",
    kinds: ["key", "sku", "other"],
    credentials: [{ option: "admin_key_env", what: "Admin API key", scope: "read-only admin key (api.usage.read, organization read)", readOnly: true, required: true }],
    everyHours: 1,
    // Costs land within hours and can be revised for a day.
    settleDays: 2,
    rereadDays: 7,
    lookback: { days: 2 },
    // https://platform.openai.com/docs/api-reference/usage/costs : "Usage and cost data are available for the past year"
    // (the costs API's HTTP 400 for an older start_time).
    history: vendorHistory(364),
    onePerType: true,
  },
  options: optionsSchema as Connector<OpenAIOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchOpenAISpend,
  derive: deriveOpenAISpend,
  collect: collectOpenAISpend,
  monitor: { run: collectOpenAI },
};
