import type { Engine } from "../engine/engine.js";
import { createEngine, type EngineSettings } from "../engine/factory.js";
import { createForexCatalog } from "./catalog.js";
import { BalancedAnalysisGate } from "./balanced-policy.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { createMt5Tools } from "./mt5-tools.js";

const FOREX_MAIN_INSTRUCTIONS = [
  "This is a Forex analysis session with six specialist agents available.",
  "For every eligible Forex setup analysis, delegate once to each of the six Forex agents: fx-trend-h4, fx-structure-h1, fx-trigger-m15, fx-volatility-execution, fx-portfolio-exposure and fx-risk-challenger. Run independent agents in parallel when possible; do not silently omit a specialist.",
  "Use H4 for the primary bias, H1 for setup structure and M15 for confirmation. Return only BUY, SELL or HOLD with evidence-backed entry area, invalidation/stop-loss, target area and reasons. If required evidence is missing, stale, contradictory or incomplete, choose HOLD.",
  "The MT5 tools are read-only. Never request, suggest or attempt order placement, modification or closure. The user alone decides whether to place any trade.",
  "The deterministic MT5 position-size calculation and risk limits are authoritative. Never invent lot size or override a rejected sizing result."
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
