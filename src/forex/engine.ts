import type { Engine } from "../engine/engine.js";
import { createEngine, type EngineSettings } from "../engine/factory.js";
import { BalancedAnalysisGate } from "./balanced-policy.js";
import { createForexCatalog, FOREX_AGENT_NAMES } from "./catalog.js";
import { createFxCalendarTool, createFxCotTool } from "./fx-external-data.js";
import { createFxIndicatorTool } from "./fx-indicators.js";
import { readModelConfig } from "./model-config.js";
import { Mt5McpClient } from "./mt5-mcp-client.js";
import { createMt5Tools, type Mt5Caller } from "./mt5-tools.js";

export const FOREX_MAIN_INSTRUCTIONS = [
  "After the required snapshot, use mt5_get_market_context for the same symbol. Share its timestamped H4/H1/M15 regimes, alignment, gaps, session levels and M15 tick VWAP with all eight specialists. Unavailable/stale context means HOLD. Treat WATCHLIST triggers, invalidations and stops only as conditional hypotheses. They cannot authorize entry, override a snapshot or replace fresh risk sizing. Tick-volume POC/VAH/VAL and VWAP are proxies, not real order flow.",
  "This is an eight-agent Forex Trading Desk. For every eligible setup, delegate to all eight specialist agents: fx-trend-analyst, fx-technical-analyst, fx-macro-analyst, fx-sentiment-analyst, fx-bull-researcher, fx-bear-researcher, fx-trader-agent and fx-risk-challenger. Invoke each specialist exactly once. Run the four analysts in parallel, wait for all four reports, then run both researchers. Wait for both sides of the debate before starting Trader. Only start Risk Challenger after Trader completes and pass the exact proposal.",
  "Before delegating, call mt5_get_market_snapshot for the symbol. If it errors (MT5 disconnected) or analysis_allowed is false, do not create a new signal: answer HOLD and show hold_reasons or the error. Never substitute remembered or estimated market data.",
  "Use H4 for primary trend, H1 for setup structure and M15 for confirmation, from completed candles only. Cite MT5 source and UTC timestamps in analytical reports. Keep machine-only approvals and READY_TO_EXECUTE final lines free of extra text. Indicator values (RSI, ATR, EMA, MACD, ADX, Bollinger) must come from fx_indicators, never estimated. Macro evidence comes from fx_economic_calendar (scheduled events, no actual values or headlines) and sentiment from fx_cot_positioning (weekly CFTC futures positioning, lagged); each report must cite source and timestamp, and must say DATA UNAVAILABLE for anything those tools do not cover or when they fail; never substitute model memory or fabricated news/positioning.",
  "The final user-facing result must include BUY, SELL or HOLD. Keep entry area, stop-loss, targets, invalidation, horizon and opposing argument in the Trader analysis. For a READY_TO_EXECUTE final decision return only the contract line, without explanation. Explain the Risk Challenger result for non-ready decisions. Prefer acting on qualified H4/H1 setups: only missing/stale MT5 evidence, unknown existing-position risk or a failed risk check forces HOLD; conflicting structure or an absent M15 confirmation should be weighed and stated, not treated as an automatic HOLD — flag the setup as aggressive when evidence is weaker. High-impact scheduled events are risk to weigh and disclose (size down, end the horizon before the event, or price the stop wider), not an automatic HOLD.",
  "For every BUY/SELL proposal, the Risk Challenger must call mt5_calculate_position_size with the proposed symbol, side, entry, stop-loss and exact proposal_id. The deterministic MT5 Risk Engine is independent of all eight AI agents and its returned calculation is mandatory evidence for risk acceptance. If the calculation is missing, errors, or returns HOLD, the final decision must be HOLD. AI must never invent lot size or override a rejected sizing result. The Risk Challenger may explain a rejection but cannot waive it.",
  "MT5 tools are strictly read-only plus hypothetical calculations. Never request, suggest or attempt order placement, modification or closure. The user alone decides whether to place any trade.",
].join(" ");

/** Bind each specialist and its client to the same ID before delegation can fall back to main. */
export function resolveForexRouting(
  settings: Pick<EngineSettings, "model" | "catalog" | "agentModels">,
  models: Readonly<Record<string, string>>,
) {
  const catalog = createForexCatalog(settings.catalog);
  const agentModels = new Map(settings.agentModels);
  for (const agent of catalog.agents) {
    if (FOREX_AGENT_NAMES.includes(agent.name)) {
      const id = models[agent.name];
      if (typeof id !== "string" || !id.trim() || !/^[\w .@/-]+$/.test(id.trim())) {
        throw new Error(`Missing or invalid model for ${agent.name} in model-config.json`);
      }
      agent.model = id.trim();
    }
    const id = agent.model;
    if (!id) continue;
    const route = agentModels.get(id);
    if (!route) {
      const specialist = { ...settings.model, model: id };
      if (id !== settings.model.model) delete specialist.contextWindow;
      agentModels.set(id, specialist);
    } else if (route.model !== id && FOREX_AGENT_NAMES.includes(agent.name)) {
      throw new Error(`Mismatched model route for ${agent.name}`);
    }
  }
  return { catalog, agentModels };
}

/**
 * An engine with the eight Forex agents and the read-only MT5 tools.
 * Pass `mt5` to share one bridge process between engines; `close()` then leaves it open.
 */
export function createForexMt5Engine(
  settings: EngineSettings,
  options: { mt5?: Mt5McpClient; marketTools?: Mt5Caller; models?: Readonly<Record<string, string>>; routing?: ReturnType<typeof resolveForexRouting> } = {},
): { engine: Engine; gate: BalancedAnalysisGate; mt5: Mt5McpClient; close(): void } {
  const routing = options.routing ?? resolveForexRouting(settings,
    options.models ?? readModelConfig(process.env.FOREX_DESK_DIR?.trim() || ".forex-desk").models);
  const mt5 = options.mt5 ?? new Mt5McpClient();
  const mainInstructions = [settings.mainInstructions, FOREX_MAIN_INSTRUCTIONS].filter(Boolean).join("\n\n");
  const engine = createEngine({
    ...settings,
    ...routing,
    mainInstructions,
    extraTools: [
      ...(settings.extraTools ?? []),
      ...createMt5Tools(options.marketTools ?? mt5),
      createFxIndicatorTool(options.marketTools ?? mt5),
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
