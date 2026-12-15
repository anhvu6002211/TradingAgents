import type { Engine } from "../engine/engine.js";
import { createEngine, type EngineSettings } from "../engine/factory.js";
import { BalancedAnalysisGate } from "./balanced-policy.js";
import { createForexCatalog } from "./catalog.js";
import { createFxCalendarTool, createFxCotTool } from "./fx-external-data.js";
import { createFxIndicatorTool } from "./fx-indicators.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { createMt5Tools } from "./mt5-tools.js";

export const FOREX_MAIN_INSTRUCTIONS = [
  "This is an eight-agent Forex Trading Desk. For every eligible setup, delegate to all eight specialist agents: fx-trend-analyst, fx-technical-analyst, fx-macro-analyst, fx-sentiment-analyst, fx-bull-researcher, fx-bear-researcher, fx-trader-agent and fx-risk-challenger. Do not silently omit a specialist; run independent analysis agents in parallel where possible, then let the Trader Agent synthesize the analyst reports and bull/bear debate.",
  "Before delegating, call mt5_get_market_snapshot for the symbol. If it errors (MT5 disconnected) or analysis_allowed is false, do not create a new signal: answer HOLD and show hold_reasons or the error. Never substitute remembered or estimated market data.",
  "Use H4 for primary trend, H1 for setup structure and M15 for confirmation, from completed candles only. Every agent report must cite the MT5 source and UTC timestamps it used. Indicator values (RSI, ATR, EMA, MACD, ADX, Bollinger) must come from fx_indicators, never estimated. Macro evidence comes from fx_economic_calendar (scheduled events, no actual values or headlines) and sentiment from fx_cot_positioning (weekly CFTC futures positioning, lagged); each report must cite source and timestamp, and must say DATA UNAVAILABLE for anything those tools do not cover or when they fail; never substitute model memory or fabricated news/positioning.",
  "The final user-facing result must include BUY, SELL or HOLD; for BUY/SELL include symbol, conditional entry area, stop-loss, target(s), invalidation and expected holding horizon. Explain the strongest opposing argument and the Risk Challenger result. Missing/stale/conflicting MT5 evidence, no valid trigger, unknown existing-position risk or failed risk check means HOLD.",
  "For every BUY/SELL proposal, the Risk Challenger must call mt5_calculate_position_size with the proposed symbol, side, entry and stop-loss. The deterministic MT5 Risk Engine is independent of all eight AI agents and its returned calculation is mandatory evidence for risk acceptance. If the calculation is missing, errors, or returns HOLD, the final decision must be HOLD. AI must never invent lot size or override a rejected sizing result. The Risk Challenger may explain a rejection but cannot waive it.",
  "MT5 tools are strictly read-only plus hypothetical calculations. Never request, suggest or attempt order placement, modification or closure. The user alone decides whether to place any trade.",
].join(" ");

/**
 * An engine with the eight Forex agents and the read-only MT5 tools.
 * Pass `mt5` to share one bridge process between engines; `close()` then leaves it open.
 */
export function createForexMt5Engine(
  settings: EngineSettings,
  options: { mt5?: Mt5McpClient } = {},
): { engine: Engine; gate: BalancedAnalysisGate; mt5: Mt5McpClient; close(): void } {
  const mt5 = options.mt5 ?? new Mt5McpClient();
  const mainInstructions = [settings.mainInstructions, FOREX_MAIN_INSTRUCTIONS].filter(Boolean).join("\n\n");
  const catalog = createForexCatalog(settings.catalog);
  // An agent naming a `model` runs on its own route: the session's route with that model id, so the
  // endpoint, key and sampling settings stay the ones the session resolved.
  const agentModels = new Map(
    catalog.agents
      .filter((agent) => agent.model !== undefined)
      .map((agent) => [agent.model as string, { ...settings.model, model: agent.model as string }]),
  );
  const engine = createEngine({
    ...settings,
    catalog,
    ...(agentModels.size ? { agentModels } : {}),
    mainInstructions,
    extraTools: [
      ...(settings.extraTools ?? []),
      ...createMt5Tools(mt5),
      createFxIndicatorTool(mt5),
      createFxCalendarTool(),
      createFxCotTool(),
    ],
  });
  return {
    engine,
    gate: new BalancedAnalysisGate(),
    mt5,
    close: () => (options.mt5 ? undefined : mt5.close()),
  };
}
