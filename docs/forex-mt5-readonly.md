# Forex MT5 read-only integration

This branch adds the first isolated building blocks. It does **not** enable live trading or wire MT5 into the default engine startup yet.

## Safety boundary

- The Python MCP server uses stdio only; it does not open a TCP listener.
- The bridge exposes seven read/calculation tools only.
- There is no `order_send`, order modification, order close, or trade execution method.
- `mt5_calculate_profit` uses MetaTrader5's hypothetical P/L calculator only.
- The TypeScript adapter has an explicit tool-name allowlist.
- Use a demo terminal first. Never paste API keys or account passwords into source files.

## ViLao model endpoint

The repository already has an OpenAI-compatible provider. To use ViLao from a PowerShell session, set:

```powershell
$env:TRADINGAGENTS_BASE_URL = "https://api.vilao.ai/v1"
$env:TRADINGAGENTS_MODEL = "<exact-model-id-from-your-ViLao-account>"
$env:TRADINGAGENTS_MODEL_API_KEY = "<your-private-api-key>"
```

Do not commit the key, put it in a source file, or paste it into chat. Function calling is model-dependent: the platform's compatibility does not guarantee that every marketplace model returns valid tool calls. Before relying on a selected model, run a controlled tool-calling test with a harmless dummy tool. No model ID or API key is hard-coded by this branch.

## Windows setup (HP Victus)

1. Install Python 3.11 or a version supported by the installed MetaTrader 5 terminal package.
2. Open MT5, sign in to a demo account, and keep the terminal running.
3. From the repository root, create and activate a virtual environment:

   ```powershell
   py -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r mt5-bridge/requirements.txt
   ```

4. Verify the bridge dependencies import:

   ```powershell
   python -c "import MetaTrader5; from mcp.server.fastmcp import FastMCP; print('ready')"
   ```

5. Run the pure risk-engine tests:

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

`risk_engine.py` is deterministic and separate from the AI. Monetary inputs must be in the account currency. It:
- applies a per-trade risk ceiling and an aggregate portfolio ceiling;
- includes estimated costs per lot;
- sums current position risk;
- rounds volume down to the broker's volume step;
- rejects a minimum lot that exceeds the remaining risk budget;
- fails closed if an existing position's risk is unknown.

The bridge position-sizing tool reads operator-only settings from environment variables: MT5_PER_TRADE_RISK_PCT (default 0.01), MT5_MAX_TOTAL_RISK_PCT (default 0.02) and MT5_ESTIMATED_COSTS_PER_LOT (default 0), MT5_MAX_TICK_AGE_SECONDS (default 30) and MT5_MAX_ENTRY_DEVIATION_POINTS (default 30). Set a realistic cost allowance for the account before demo testing; zero is not a claim that trading costs are zero. All calculations are in the broker account currency and use the actual MT5 balance and contract specifications. The current defaults are not configured to a real account.

## Current integration status

The default CLI still does not start MT5 automatically. Programmatic callers can explicitly opt in with createForexMt5Engine(settings) from src/forex/engine.ts; it adds the allowlisted MT5 tools to the main agent and returns a close() function that must be called when the session ends. The MCP process starts lazily on the first MT5 tool call. This helper does not change the default CLI or model provider settings. Do not run this branch against a live account.
