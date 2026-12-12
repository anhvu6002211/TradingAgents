# Forex MT5 read-only integration

This branch contains opt-in Forex research building blocks. It does **not** enable live trading or wire MT5 into the default CLI startup.

## Safety boundary

- The Python MCP server uses stdio only; it does not open a TCP listener.
- The bridge exposes seven read/calculation tools only.
- There is no `order_send`, order modification, order close, or trade execution method.
- `mt5_calculate_profit` uses MetaTrader5's hypothetical P/L calculator only.
- `mt5_calculate_position_size` calculates a risk-capped volume; it does not submit an order.
- The TypeScript adapter has an explicit tool-name allowlist.
- Use a demo terminal first. Never paste API keys or account passwords into source files.

## Forex Trading Desk: eight AI agents + independent Risk Engine

The opt-in `createForexMt5Engine(settings)` adds eight specialist agents. The main agent is instructed to consult all eight for each eligible setup:

1. `fx-trend-analyst` — H4/H1 trend, swing structure and market regime from completed candles.
2. `fx-technical-analyst` — H1/M15 price structure, support/resistance, breakouts, retests and entry confirmation.
3. `fx-macro-analyst` — central-bank policy, rates, USD drivers and economic releases.
4. `fx-sentiment-analyst` — positioning, crowding and market sentiment.
5. `fx-bull-researcher` — strongest evidence-based BUY thesis and its invalidation.
6. `fx-bear-researcher` — strongest evidence-based SELL thesis and its invalidation.
7. `fx-trader-agent` — synthesizes analysis and debate into BUY/SELL/HOLD with conditional entry, SL, TP and holding horizon.
8. `fx-risk-challenger` — challenges the proposed setup, broker conditions and aggregate exposure.

The deterministic Risk Engine is separate from the eight AI agents. It remains the only authority for position sizing, per-trade risk, aggregate open-position risk, broker minimum volume and risk acceptance. It can reject a proposal regardless of the AI consensus.

### Important: macro and sentiment data providers

The current branch does not yet connect a live economic-calendar/news provider or a positioning/sentiment provider. Those two agents are deliberately configured to report **DATA UNAVAILABLE** unless current, timestamped evidence is explicitly supplied through the analysis request or a connected tool. They must not invent headlines, event values, COT/retail positioning, order flow or sentiment scores. Connecting reliable providers is a separate implementation step; until then, do not treat their reports as live market intelligence.

The intended decision flow is H4 trend -> H1/M15 technical setup -> macro/sentiment evidence check -> bull/bear debate -> Trader Agent proposal -> Risk Challenger -> deterministic Risk Engine -> human review. The agents do not place trades. Missing/stale data, conflicting timeframes, unknown open-position risk, or a broker minimum volume above the risk budget must result in HOLD.

## Balanced analysis gate

`src/forex/balanced-policy.ts` provides `BalancedAnalysisGate` for callers that poll MT5 more frequently than they call the AI team:

- Suggested MT5 polling interval: 10 seconds.
- A full multi-agent run is eligible only on a new completed H1 candle or a changed non-empty setup fingerprint.
- Default cooldown: 60 minutes.
- Default ceiling: 6 full desk runs per UTC day (about 180 in a 30-day month if every daily allowance is used). A full desk run may produce multiple model/API calls because it invokes eight agents; this is not a six-call API limit.
- The gate is in-memory. A caller that needs limits to survive restarts must persist its state.
- The gate does not enforce a currency spend ceiling; provider usage and pricing still need a separate budget guard.

The caller must consult the gate before starting a full AI analysis. The current default CLI does not yet run this scheduler automatically.

Example:

```ts
const { engine, gate, close } = createForexMt5Engine(settings);
const decision = gate.shouldAnalyze({
  closedH1CandleTime: latestClosedH1CandleTime,
  setupFingerprint: currentSetupFingerprint,
});
if (decision.analyze) {
  // Ask the engine only when the gate allows a full eight-agent desk run.
  const turn = engine.ask("Analyze the current Forex setup in read-only mode.");
}
```

Call `close()` when the session ends. The caller owns the polling loop and must not ask the engine on every poll.

## ViLao model endpoint

The repository already has an OpenAI-compatible provider. To use ViLao from a PowerShell session, set:

```powershell
$env:TRADINGAGENTS_BASE_URL = "https://api.vilao.ai/v1"
$env:TRADINGAGENTS_MODEL = "<exact-model-id-from-your-ViLao-account>"
$env:TRADINGAGENTS_MODEL_API_KEY = "<your-private-api-key>"
```

Do not commit the key, put it in a source file, or paste it into chat. Function calling is model-dependent: the platform's compatibility does not guarantee that every marketplace model returns valid tool calls. Before relying on a selected model, run a controlled tool-calling test with a harmless dummy tool. No model ID or API key is hard-coded by this branch.

## Windows setup (HP Victus)

1. Install Node.js 22 or newer.
2. Install Python 3.11 or a version supported by the installed MetaTrader 5 terminal package.
3. Open MT5, sign in to a demo account, and keep the terminal running.
4. From the repository root, create and activate a virtual environment:

   ```powershell
   py -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r mt5-bridge/requirements.txt
   ```

5. Verify the bridge dependencies import:

   ```powershell
   python -c "import MetaTrader5; from mcp.server.fastmcp import FastMCP; print('ready')"
   ```

6. Run the pure risk-engine tests:

   ```powershell
   cd mt5-bridge
   python -m unittest -v
   cd ..
   ```

The MCP server is launched by the TypeScript client as `python -u mt5-bridge/server.py`. If MT5 is installed in a non-default location, set `MT5_TERMINAL_PATH` to the terminal executable path before launching TradingAgents.

## Data contract

- Candle timeframes are restricted to H4, H1 and M15.
- The bridge requests bars starting at MT5 position 1, excluding the forming candle at position 0.
- Prices and timestamps are returned as UTC ISO-8601 values.
- Contract values and volume limits come from the connected broker's live symbol specification; no pip-value assumptions are hard-coded.
- Open positions without a measurable stop-loss risk are marked unknown. Risk sizing must reject new exposure until that uncertainty is resolved.

## Risk sizing

`risk_engine.py` is deterministic and separate from the AI. It:
- applies a per-trade risk ceiling and an aggregate portfolio ceiling;
- includes estimated costs per lot;
- sums current position risk;
- rounds volume down to the broker's volume step;
- rejects a minimum lot that exceeds the remaining risk budget;
- fails closed if an existing position's risk is unknown.

The bridge position-sizing tool reads operator-only settings from environment variables: `MT5_PER_TRADE_RISK_PCT` (default 0.01), `MT5_MAX_TOTAL_RISK_PCT` (default 0.02), `MT5_ESTIMATED_COSTS_PER_LOT` (default 0), `MT5_MAX_TICK_AGE_SECONDS` (default 30) and `MT5_MAX_ENTRY_DEVIATION_POINTS` (default 30). Set a realistic cost allowance for the account before demo testing; zero is not a claim that trading costs are zero. All calculations are in the broker account currency and use the actual MT5 balance and contract specifications. The current defaults are not configured to a real account.

## Current integration and verification status

- The default CLI still does not start MT5 automatically or run the Balanced scheduler. Programmatic callers can explicitly opt in with `createForexMt5Engine(settings)` from `src/forex/engine.ts`; it adds the eight Forex agents and allowlisted MT5 tools, and returns a `close()` function that must be called when the session ends.
- The MCP process starts lazily on the first MT5 tool call.
- The Balanced gate is a separate helper; it must be called by the application before starting a full AI run. Its daily count resets on UTC date change and is not persisted across process restarts.
- ViLao has not been tested with a real account API key/model in this branch. Confirm the chosen model's function-calling behavior locally before using it.
- Macro/news and sentiment/positioning providers are not connected yet. The corresponding agents must report unavailable data rather than hallucinate.
- Do not run this branch against a live account. Keep all testing read-only on an MT5 demo terminal.
