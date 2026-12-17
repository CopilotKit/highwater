import { object, string } from "../../config/schema.ts";
import type { Connector } from "../types.ts";
import { aiOptions, type AiLimits } from "../ai-limits.ts";
import { collectXai } from "./monitor.ts";
import { collectXaiSpend, deriveXaiSpend, fetchXaiSpend } from "./spend.ts";
import { historyCap } from "../history.ts";

const DEFAULT_SERVICE = "xai";

export interface XaiOptions {
  /** The service its API spend lands on. */
  service: string;
  auth: Record<string, string>;
  limits: AiLimits;
}

const optionsSchema = object({ ...aiOptions("xai", "management_key_env", "XAI_MANAGEMENT_KEY").shape, service: string({ default: DEFAULT_SERVICE }) });

/**
 * xAI: API spend per API key (flat list) with the usage line inside each key, from the Management API usage series
 * (spend.ts); per-key 24 h and 7 day spend, the prepaid balance and the postpaid spending limit for the AI key monitor
 * (monitor.ts). The team is read from the management key, so the only credential is the key.
 */
export const xai: Connector<XaiOptions> = {
  describe: {
    type: "xai",
    vendor: "xai",
    name: "xAI",
    defaultCategory: "ai-api",
    costType: "metered",
    kinds: ["key", "sku"],
    credentials: [{ option: "management_key_env", what: "Management key", scope: "team management key; read only in use: key list, usage, prepaid balance and spending limits (xAI has no read-only management scope)", readOnly: false, required: true }],
    everyHours: 1,
    settleDays: 1,
    rereadDays: 7,
    // https://docs.x.ai/developers/rest-api-reference/management/billing : the usage API documents no history limit.
    history: historyCap("xAI documents no history limit for the usage API"),
    lookback: { days: 2 },
    onePerType: true,
  },
  options: optionsSchema as Connector<XaiOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchXaiSpend,
  derive: deriveXaiSpend,
  collect: collectXaiSpend,
  monitor: { run: collectXai },
};
