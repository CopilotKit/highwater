import { object, string } from "../../config/schema.ts";
import type { Connector } from "../types.ts";
import { aiOptions, type AiLimits } from "../ai-limits.ts";
import { collectElevenLabs } from "./monitor.ts";
import { collectElevenLabsSpend, deriveElevenLabsSpend, fetchElevenLabsSpend } from "./spend.ts";
import { historyCap } from "../history.ts";

const DEFAULT_SERVICE = "elevenlabs";

export interface ElevenLabsOptions {
  /** The service its overage lands on. */
  service: string;
  auth: Record<string, string>;
  limits: AiLimits;
}

const optionsSchema = object({ ...aiOptions("elevenlabs", "api_key_env", "ELEVENLABS_API_KEY").shape, service: string({ default: DEFAULT_SERVICE }) });

/**
 * ElevenLabs: the overage (usage-based billing) added each day, from daily snapshots of the subscription (spend.ts);
 * one workspace watch of credits used against the plan limit, with uncapped overage flagged, for the AI key monitor
 * (monitor.ts). The plan fee stays a card charge: keep the card ledger as the service's spend source.
 */
export const elevenlabs: Connector<ElevenLabsOptions> = {
  describe: {
    type: "elevenlabs",
    vendor: "elevenlabs",
    name: "ElevenLabs",
    defaultCategory: "ai-api",
    costType: "metered",
    kinds: ["sku"],
    credentials: [{ option: "api_key_env", what: "API key", scope: "API key restricted to User: read (GET /v1/user/subscription), every other permission off", readOnly: true, required: true }],
    everyHours: 6,
    settleDays: 1,
    rereadDays: 1,
    // https://elevenlabs.io/docs/api-reference/user/subscription/get : the subscription as it is now; no history to read.
    history: historyCap("the subscription endpoint serves only the current state: each read stores today's snapshot", 0),
    lookback: { days: 1 },
    // A snapshot's rise covers the days since the one before it (or since its period began): every derive rebooks the
    // last month and a day from the stored snapshots, so none of those days is left out.
    rederiveDays: 32,
    // A rise spread over the days it covers (1): rebuild the stored history once, from the stored snapshots.
    deriveVersion: 1,
    onePerType: true,
  },
  options: optionsSchema as Connector<ElevenLabsOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchElevenLabsSpend,
  derive: deriveElevenLabsSpend,
  collect: collectElevenLabsSpend,
  monitor: { run: collectElevenLabs },
};
