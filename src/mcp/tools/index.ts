/**
 * The production tool registry: every MCP tool's factory, in the order of spec section 8 (8.1 overview, 8.2 services
 * and alerts, 8.3 admin-only, 8.4 operate). `toolsFor(config)` builds the list for the running config once, at start.
 */
import type { SpendConfig } from "../../config/index.ts";
import type { McpTool, McpToolFactory } from "../types.ts";
import { acknowledgeAlertTool } from "./acknowledge-alert.ts";
import { actionStatusTool } from "./action-status.ts";
import { budgetStatusTool } from "./budget-status.ts";
import { cardTransactionsTool } from "./card-transactions.ts";
import { dataFreshnessTool } from "./data-freshness.ts";
import { excludedSpendTool } from "./excluded-spend.ts";
import { forecastTool } from "./forecast.ts";
import { listAlertsTool } from "./list-alerts.ts";
import { personalChargesTool } from "./personal-charges.ts";
import { requestCollectTool } from "./request-collect.ts";
import { serviceSpendTool } from "./service-spend.ts";
import { spendSummaryTool } from "./spend-summary.ts";
import { subscriptionSpendTool } from "./subscription-spend.ts";

export const TOOL_FACTORIES: readonly McpToolFactory[] = [
  spendSummaryTool,
  forecastTool,
  budgetStatusTool,
  serviceSpendTool,
  subscriptionSpendTool,
  listAlertsTool,
  dataFreshnessTool,
  cardTransactionsTool,
  personalChargesTool,
  excludedSpendTool,
  requestCollectTool,
  acknowledgeAlertTool,
  actionStatusTool,
];

export function toolsFor(config: SpendConfig): McpTool[] {
  return TOOL_FACTORIES.map((f) => f(config));
}
