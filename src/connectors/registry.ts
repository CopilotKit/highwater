import { anthropic } from "./anthropic/index.ts";
import { awsCostExplorer } from "./aws-cost-explorer/index.ts";
import { azureCost } from "./azure-cost/index.ts";
import { billingMail } from "./billing-mail/index.ts";
import { brex } from "./brex/index.ts";
import { cloudflare } from "./cloudflare/index.ts";
import { claudeCode } from "./claude-code/index.ts";
import { datadog } from "./datadog/index.ts";
import { depot } from "./depot/index.ts";
import { elevenlabs } from "./elevenlabs/index.ts";
import { expo } from "./expo/index.ts";
import { gcpBilling } from "./gcp-billing/index.ts";
import { github } from "./github/index.ts";
import { langsmith } from "./langsmith/index.ts";
import { mercury } from "./mercury/index.ts";
import { neon } from "./neon/index.ts";
import { openai } from "./openai/index.ts";
import { openrouter } from "./openrouter/index.ts";
import { plaid } from "./plaid/index.ts";
import { posthog } from "./posthog/index.ts";
import { railway } from "./railway/index.ts";
import { ramp } from "./ramp/index.ts";
import type { Connector } from "./types.ts";
import { vercel } from "./vercel/index.ts";
import { xai } from "./xai/index.ts";

/** Every built-in connector, keyed by type. The core reaches vendors only through this table. Runway monitors run in this order. */
const REGISTRY: Record<string, Connector> = Object.fromEntries(
  [github, awsCostExplorer, depot, brex, ramp, billingMail, openrouter, openai, anthropic, xai, elevenlabs, datadog, vercel, neon, gcpBilling, azureCost, claudeCode, posthog, langsmith, railway, cloudflare, expo, plaid, mercury].map((c) => [c.describe.type, c]),
);

export function connectorFor(type: string): Connector | null {
  return REGISTRY[type] ?? null;
}

/** The connectors with a runway monitor (the `runway` command), in run order. */
export function monitoredConnectors(): Connector[] {
  return Object.values(REGISTRY).filter((c) => c.monitor);
}

export function connectorTypes(): string[] {
  return Object.keys(REGISTRY).sort();
}

/** Display name of a connector type, e.g. "OpenAI". Unknown types are shown as they are. */
export function vendorName(type: string): string {
  return REGISTRY[type]?.describe.name ?? type;
}
