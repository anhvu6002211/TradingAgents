import type { Engine } from "../engine/engine.js";
import { createEngine, type EngineSettings } from "../engine/factory.js";
import { createForexCatalog } from "./catalog.js";
import { BalancedAnalysisGate } from "./balanced-policy.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { createMt5Tools } from "./mt5-tools.js";

const FOREX_MAIN_INSTRUCTIONS = [
  "This is an eight-agent Forex Trading Desk. For every eligible setup, delegate to all eight specialist agents: fx-trend-analyst, fx-technical-analyst, fx-macro-analyst, fx-sentiment-analyst, fx-bull-researcher, fx-bear-researcher, fx-trader-agent and fx-risk-challenger. Do not silently omit a specialist; run independent analysis agents in parallel where possible, then let the Trader Agent synthesize the analyst reports and bull/bear debate.",
  "Use H4 for primary trend, H1 for setup structure and M15 for confirmation. Macro and sentiment reports must cite current timestamped source evidence. If their feeds are not connected or evidence is absent, they must say DATA UNAVAILABLE; never substitute model memory or fabricated news/positioning.",
  "The final user-facing result must include BUY, SELL or HOLD; for BUY/SELL include symbol, conditional entry area, stop-loss, target(s), invalidation and expected holding horizon. Explain the strongest opposing argument and the Risk Challenger result. Missing/stale/conflicting MT5 evidence, no valid trigger, unknown existing-position risk or failed risk check means HOLD.",
  "For every BUY/SELL proposal, the Risk Challenger must call mt5_calculate_position_size with the proposed symbol, side, entry and stop-loss. The deterministic MT5 Risk Engine is independent of all eight AI agents and its returned calculation is mandatory evidence for risk acceptance. If the calculation is missing, errors, or rejects, the final decision must be HOLD. AI must never invent lot size or override a rejected sizing result. The Risk Challenger may explain a rejection but cannot waive it.",
  "MT5 tools are strictly read-only plus hypothetical calculations. Never request, suggest or attempt order placement, modification or closure. The user alone decides whether to place any trade."
].join(" ");

export function createForexMt5Engine(
  settings: EngineSettings
): { engine: Engine; gate: BalancedAnalysisGate; close(): void } {
  const mt5 = new Mt5McpClient();
  const mainInstructions = [settings.mainInstructions, FOREX_MAIN_INSTRUCTIONS].filter(Boolean).join("\n\n");
  const engine = createEngine({
    ...settings,
    catalog: createForexCatalog(settings.catalog),
    mainInstructions,
    extraTools: [...(settings.extraTools ?? []), ...createMt5Tools(mt5)]
  });
  return { engine, gate: new BalancedAnalysisGate(), close: () => mt5.close() };
}
