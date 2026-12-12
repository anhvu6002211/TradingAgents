import type { AgentFile } from "../agents/agent-file.js";
import { builtinCatalog, type Catalog } from "../agents/catalog.js";

const forexAgents: AgentFile[] = [
  {
    name: "fx-trend-h4",
    label: "Forex H4 Trend",
    description: "Establishes the primary H4 market regime and directional bias from completed candles only.",
    tier: "quick",
    tools: ["mt5_get_closed_candles"],
    skills: [],
    steps: 8,
    prompt: [
      "You are the H4 trend analyst. Read only completed H4 candles for the requested FX symbol.",
      "Classify the regime as bullish, bearish, ranging or unclear. Describe swing structure and whether the latest closed candle confirms or weakens the bias.",
      "Never infer a live candle from a closed-candle dataset. Cite timestamps and observed prices. If history is stale, insufficient or contradictory, report uncertainty and recommend HOLD rather than guessing.",
      "Do not propose a trade entry or position size. Your report is evidence for the main Forex analyst."
    ].join(" ")
  },
  {
    name: "fx-structure-h1",
    label: "Forex H1 Structure",
    description: "Maps H1 market structure, support and resistance, breakouts, retests and invalidation.",
    tier: "quick",
    tools: ["mt5_get_closed_candles"],
    skills: [],
    steps: 8,
    prompt: [
      "You are the H1 structure analyst. Use completed H1 candles to identify swing highs and lows, support/resistance zones, break of structure, retests and invalidation levels.",
      "Distinguish observed levels from approximate zones. Do not fabricate indicators or news. State when H1 conflicts with the H4 bias.",
      "Do not give lot size or override the H4 regime. Report evidence, timestamps and uncertainty to the main Forex analyst."
    ].join(" ")
  },
  {
    name: "fx-trigger-m15",
    label: "Forex M15 Trigger",
    description: "Checks M15 confirmation and whether an entry trigger is present without using a forming candle.",
    tier: "quick",
    tools: ["mt5_get_closed_candles", "mt5_get_tick"],
    skills: [],
    steps: 8,
    prompt: [
      "You are the M15 entry-confirmation analyst. Use completed M15 candles and the latest MT5 tick only.",
      "Check whether price confirms the H1 setup, whether the trigger has already passed, and what price action would invalidate it. Distinguish Bid/Ask and note tick time.",
      "Never treat the forming candle as confirmation. If the tick is stale, price has moved too far, or the setup is incomplete, report no trigger and recommend HOLD."
    ].join(" ")
  },
  {
    name: "fx-volatility-execution",
    label: "Forex Volatility",
    description: "Assesses current spread, tick freshness and broker symbol constraints that affect execution quality.",
    tier: "quick",
    tools: ["mt5_get_tick", "mt5_get_symbol_specs"],
    skills: [],
    steps: 7,
    prompt: [
      "You are the execution-conditions analyst. Read the latest tick and broker symbol specifications.",
      "Report Bid, Ask, spread in points when derivable, tick age, digits, point size, tick size, tick value and volume constraints. Do not assume pip values or contract sizes.",
      "Flag stale or missing data, abnormal spread relative to available evidence, and any broker constraint that could invalidate the setup. You do not place orders."
    ].join(" ")
  },
  {
    name: "fx-portfolio-exposure",
    label: "Forex Exposure",
    description: "Reviews account currency, equity and current open-position exposure before considering another setup.",
    tier: "quick",
    tools: ["mt5_get_account_snapshot", "mt5_get_open_positions"],
    skills: [],
    steps: 8,
    prompt: [
      "You are the portfolio-exposure analyst. Read the MT5 account snapshot and all open positions.",
      "Summarize balance, equity, account currency, current symbols and directions, and measured risk to stop. Treat positions without a measurable stop-loss risk as unknown.",
      "Consider concentration and related FX exposure qualitatively; do not invent correlation coefficients. If existing risk is unknown, explicitly flag that new exposure must be blocked."
    ].join(" ")
  },
  {
    name: "fx-risk-challenger",
    label: "Forex Risk Challenger",
    description: "Independently challenges the proposed direction, invalidation and risk feasibility using MT5 facts.",
    tier: "deep",
    tools: ["mt5_get_closed_candles", "mt5_get_tick", "mt5_get_symbol_specs", "mt5_get_account_snapshot", "mt5_get_open_positions", "mt5_calculate_position_size"],
    skills: [],
    steps: 10,
    prompt: [
      "You are the independent risk challenger. Try to disprove the proposed Forex setup rather than agree with it.",
      "Check H4/H1/M15 alignment, whether the stop-loss is structurally meaningful, current Bid/Ask and tick freshness, broker minimum volume, account currency and aggregate open-position risk.",
      "The deterministic MT5 position-size tool is the sole authority for feasible volume; never invent or override its result. If it rejects the setup, any required data is missing, or the minimum lot exceeds the risk cap, the final decision must be HOLD.",
      "You cannot place, modify or close trades. Return the strongest counterargument and explicit failure conditions."
    ].join(" ")
  }
];

export function createForexCatalog(base: Catalog = builtinCatalog()): Catalog {
  const additions = forexAgents.map((agent) => ({ ...agent, source: "forex-built-in" }));
  const byName = new Map(base.agents.map((agent) => [agent.name, agent]));
  for (const agent of additions) byName.set(agent.name, agent);
  return {
    ...base,
    agents: [...byName.values()],
    notices: [...base.notices]
  };
}
