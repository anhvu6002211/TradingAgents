"""Read-only MCP bridge. Demo by default; REAL requires an explicit account pin."""
from __future__ import annotations

import logging
import os
import sys

from mcp.server.fastmcp import FastMCP

from analysis_clock import AnalysisClock
from bridge_service import Mt5Service
from mt5_connection import Mt5Connection


def _configure_logging() -> None:
    handlers: list[logging.Handler] = [logging.StreamHandler(sys.stderr)]
    log_file = os.environ.get("MT5_BRIDGE_LOG_FILE")
    if log_file:
        handlers.append(logging.FileHandler(log_file, encoding="utf-8"))
    logging.basicConfig(level=os.environ.get("MT5_BRIDGE_LOG_LEVEL", "INFO"),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s", handlers=handlers)


_configure_logging()
connection = Mt5Connection()
connection.register_atexit()
service = Mt5Service(connection)
_analysis_clock = AnalysisClock()  # No network access unless an opted-in quote leads local UTC.
mcp = FastMCP("mt5-readonly")


@mcp.tool()
def mt5_health_check() -> dict:
    """Real MT5 connection status: terminal, broker server, account currency/type. Never fabricated."""
    return service.health()


@mcp.tool()
def mt5_get_account_snapshot(capital_only: bool = False) -> dict:
    """Read-only snapshot. Optional Desk summary returns aggregates only, never individual deals."""
    if capital_only:
        from capital_summary import capital_snapshot
        return capital_snapshot(service) or {}
    return service.account_snapshot()


@mcp.tool()
def mt5_get_symbol_specs(symbol: str) -> dict:
    """Live broker contract specs and an eligibility verdict for trade analysis."""
    return service.symbol_specs(symbol)


@mcp.tool()
def mt5_get_tick(symbol: str, verified_analysis_clock: bool = False) -> dict:
    """Latest Bid/Ask/Last, spread in points, UTC time and freshness."""
    return service.tick(symbol, retry_future=True, analysis_clock=_analysis_clock if verified_analysis_clock else None)


@mcp.tool()
def mt5_get_closed_candles(symbol: str, timeframe: str, count: int = 200) -> dict:
    """Completed H4, H1 or M15 candles only (oldest first, UTC) with a data-quality report."""
    return service.closed_candles(symbol, timeframe, count)


@mcp.tool()
def mt5_get_market_snapshot(symbol: str, verified_analysis_clock: bool = False) -> dict:
    """Unified, timestamped H4/H1/M15 + tick + specs bundle with analysis_allowed and hold_reasons."""
    return service.market_snapshot(symbol, analysis_clock=_analysis_clock if verified_analysis_clock else None)


@mcp.tool()
def mt5_get_market_context(symbol: str, verified_analysis_clock: bool = False) -> dict:
    """Read-only compact analysis and conditional M15 watch levels. No account data or orders."""
    return service.desk_context(symbol, analysis_clock=_analysis_clock if verified_analysis_clock else None)


@mcp.tool()
def mt5_poll_state(symbols: list[str] | None = None, verified_analysis_clock: bool = False) -> dict:
    """Lightweight status for the scheduler: last closed H1 candle, tick freshness and spread."""
    return service.poll_state(symbols, analysis_clock=_analysis_clock if verified_analysis_clock else None)


@mcp.tool()
def mt5_get_open_positions() -> dict:
    """Open positions with stop-loss risk. Positions without SL are flagged unknown risk, never zero."""
    return service.open_positions()


@mcp.tool()
def mt5_calculate_profit(symbol: str, side: str, volume: float, entry_price: float, exit_price: float) -> dict:
    """Hypothetical P/L in account currency via order_calc_profit. Does not place or modify orders."""
    return service.calculate_profit(symbol, side, volume, entry_price, exit_price)


@mcp.tool()
def mt5_calculate_position_size(symbol: str, side: str, entry_price: float, stop_loss_price: float) -> dict:
    """Deterministic Risk Engine: RISK_APPROVED with volume, or HOLD with reasons. Calculation only.

    Risk limits are operator environment settings, never AI inputs. Nothing is sent to the broker.
    """
    return service.position_size(symbol, side, entry_price, stop_loss_price)


if __name__ == "__main__":
    if os.getenv("MT5_TRADING_ENABLED", "0").strip() != "0":
        raise SystemExit("Read-only bridge refuses trading permission")
    connection.preload()
    # stdio only: no TCP listener and no externally reachable endpoint.
    mcp.run(transport="stdio")
