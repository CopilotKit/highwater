import type { MonitorResult } from "../types.ts";

/**
 * Phase 2 stub: collects nothing. It runs when an enabled `anthropic` connector has its key env var set.
 *
 * Plan:
 * - GET /v1/organizations/api_keys (owner via created_by + /v1/organizations/users)
 * - cost by api_key_id from the analytics cost API (4-24 h lag)
 * - near-real-time burn from /v1/organizations/usage_report/messages (tokens, ~30 min lag)
 * - balance, workspace and org spend limits are console only: they would come from the connector's
 *   `limits` block in highwater.yaml (today only `reviewed_*` and `auto_recharge` are accepted there)
 */
export async function collectAnthropic(): Promise<MonitorResult> {
  return { watches: [], snapshots: [] };
}

export const ANTHROPIC_STUB_NOTE = "Anthropic: Phase 2 stub, nothing collected";
