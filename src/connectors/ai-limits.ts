import { boolean, envName, isoDate, list, number, object, optional, string, type Schema } from "../config/schema.ts";

/**
 * Console-only values for an AI provider, copied by hand (the API cannot read them). Every AI
 * connector takes this block. Only the openai collector reads `balance`, `org_limit` and
 * `project_limits` (OpenRouter's balance comes from its API; Anthropic is a stub), so the other
 * connectors reject them instead of ignoring them. `reviewed_*` and `auto_recharge` feed the digest.
 */
export const aiLimitsSchema = object({
  reviewed_at: optional(isoDate()),
  reviewed_by: optional(string()),
  // Prepaid balance: amount on as_of; the job subtracts API costs since then.
  balance: optional(object({ amount: number({ min: 0 }), as_of: isoDate({ time: true }) })),
  org_limit: optional(object({ monthly: number({ min: 0 }), enforced: boolean(true) })),
  project_limits: list(object({ project_id: string(), name: optional(string()), monthly: number({ min: 0 }), enforced: boolean(true) })),
  auto_recharge: optional(object({ enabled: boolean(false), floor: optional(number({ min: 0 })), amount: optional(number({ min: 0 })) })),
});

export type AiLimits = ReturnType<typeof aiLimitsSchema>;

const OPENAI_ONLY = ["balance", "org_limit", "project_limits"] as const;

/** The limits block for a connector that does not read the openai-only keys: they are config errors there. */
function reviewOnlyLimits(type: string): Schema<AiLimits> {
  return (v, path, issues) => {
    const l = aiLimitsSchema(v, path, issues);
    const raw = v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    for (const k of OPENAI_ONLY) {
      if (raw[k] != null) issues.push({ path: `${path}.${k}`, message: `is not read for ${type} (only openai reads ${OPENAI_ONLY.join(", ")}); remove it` });
    }
    return l;
  };
}

/** Options of an AI connector: its key's env var name and its console limits. */
export const aiOptions = (type: string, keyOption: string, defaultEnv: string) =>
  object({
    auth: object({ [keyOption]: envName(defaultEnv) }),
    limits: type === "openai" ? aiLimitsSchema : reviewOnlyLimits(type),
  });
