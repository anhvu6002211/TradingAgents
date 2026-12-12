# Forex MT5 read-only integration

This branch adds the first isolated building blocks. It does **not** enable live trading or wire MT5 into the default engine startup yet.

## Safety boundary

- The Python MCP server uses stdio only; it does not open a TCP listener.
- The bridge exposes six read/calculation tools only.
- There is no `order_send`, order modification, order close, or trade execution method.
- `mt5_calculate_profit` uses MetaTrader5's hypothetical P/L calculator only.
- The TypeScript adapter has an explicit tool-name allowlist.
- Use a demo terminal first. Never paste API keys or account passwords into source files.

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

The current defaults are not configured to a real account. The operator must supply verified account-currency amounts and risk limits before any demo evaluation.

## Current integration status

The MCP client and tool factory are reusable modules, but the default engine composition root remains unchanged. The next integration task is to add explicit opt-in configuration and lifecycle management, then test against a demo terminal. Do not run this branch against a live account.
