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

### Data sources for indicators, macro and sentiment

- `fx_indicators`: EMA, SMA, RSI, ATR, MACD, ADX, Bollinger, Stochastic and ROC computed from completed MT5 candles (H4/H1/M15) with the repository's TA-Lib-compatible indicator code; refuses stale/invalid candles. Used by trend, technical, bull, bear, trader and risk agents.
- `fx_economic_calendar`: ForexFactory current-week calendar feed (https://nfs.faireconomy.media/ff_calendar_thisweek.json), no API key; gives UTC time, impact, forecast and previous values; has NO actual values and NO headlines; cached 30 minutes. Used by macro, trader and risk agents.
- `fx_cot_positioning`: CFTC Traders in Financial Futures weekly file (https://www.cftc.gov/dea/newcot/FinFutWk.txt), no API key; leveraged funds, asset managers, dealers and small traders long, short, net and weekly change; positions as of Tuesday, released Friday; cached 6 hours. Used by the sentiment agent.
- Still unavailable (agents must say **DATA UNAVAILABLE**): news headlines, actual release values, central-bank commentary, rate expectations, retail sentiment and order flow.
- Both external sources are public read-only GET requests; nothing about the user or account is sent.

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

### Per-agent models

Each of the eight desk agents may run on its own model: `src/forex/catalog.ts` names a `model` id per agent (as the endpoint names it). An agent's model goes to the same endpoint and key the session's model uses, so only the ids need to be right:

| Agent | Model id in catalog |
| --- | --- |
| Trend Analyst | `occ` |
| Technical Analyst | `gx` |
| Macro Analyst | `gx` |
| Sentiment Analyst | `occ` |
| Bull Researcher | `gx` |
| Bear Researcher | `gx` |
| Trader Agent | `gx` |
| Risk Challenger | `mx` |

If an agent's id does not exist on the endpoint, that agent's calls fail at run time and the run ends in an error; the session's own model (from `TRADINGAGENTS_MODEL`) is the fallback for any agent without a `model` line. Rebuild with `npm run build` after changing the ids.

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

### Symbols: FX, gold and bitcoin

`MT5_ALLOWED_SYMBOLS` (comma-separated) defaults to `EURUSD,GBPUSD,XAUUSD,BTCUSD`. Use your broker's exact names (for example `XAUUSDm`, `BTCUSD.r`); a symbol whose live specs are incomplete or whose trade mode is not full trading is still forced to HOLD. The old `MT5_ENABLE_XAUUSD` switch is gone: the allowlist alone decides.

The global point limits (`MT5_MAX_SPREAD_POINTS` 30, `MT5_SLIPPAGE_POINTS` 10, `MT5_MAX_ENTRY_DEVIATION_POINTS` 30) are sized for FX. Gold and bitcoin use defaults in USD, converted with the broker's live `point`:

| Class | Symbols | Max spread | Slippage | Entry within | Daily break tolerated |
|---|---|---|---|---|---|
| metal | XAU*, XAG*, GOLD* | 0.50 | 0.30 | 1.00 | up to 2 h mid-week gap |
| crypto | BTC*, XBT* | 50 | 30 | 100 | up to 2 h mid-week gap |

Any setting can be overridden per symbol by appending the symbol name, upper-cased with non-alphanumerics as `_`: `MT5_MAX_SPREAD_POINTS_BTCUSD=3000`, `MT5_SLIPPAGE_POINTS_XAUUSDM=40`. Gold and bitcoin commissions differ from FX, so they do **not** reuse `MT5_ESTIMATED_COSTS_PER_LOT`: set `MT5_ESTIMATED_COSTS_PER_LOT_XAUUSD` and `MT5_ESTIMATED_COSTS_PER_LOT_BTCUSD` (account currency per 1.0 lot round trip), or the Risk Engine returns HOLD.

External evidence: the calendar lists only USD releases for XAUUSD/BTCUSD. CFTC positioning covers CME Bitcoin (code 133741); gold futures are in the Disaggregated report, which is not read, so gold sentiment is reported as unavailable.

Four symbols mean up to twice as many AI runs as two; the daily AI budget (`ai-budget.ts`) still caps the total.

## Current integration and verification status

- The default CLI still does not start MT5 automatically or run the Balanced scheduler. Programmatic callers can explicitly opt in with `createForexMt5Engine(settings)` from `src/forex/engine.ts`; it adds the eight Forex agents and allowlisted MT5 tools, and returns a `close()` function that must be called when the session ends.
- The MCP process starts lazily on the first MT5 tool call.
- The Balanced gate is a separate helper; it must be called by the application before starting a full AI run. Its daily count resets on UTC date change and is not persisted across process restarts.
- ViLao has not been tested with a real account API key/model in this branch. Confirm the chosen model's function-calling behavior locally before using it.
- Indicator, economic-calendar and CFTC COT tools are connected. Headlines, actual release values and retail sentiment are still not connected; agents must report them as unavailable.
- Do not run this branch against a live account. Keep all testing read-only on an MT5 demo terminal.
