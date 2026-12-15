"""Local stdio MCP bridge for MetaTrader 5. Read-only by design.

Exposes read and hypothetical-calculation tools only. There is no order placement, modification
or closing code path: every MT5 call goes through readonly_guard.ReadOnlyMt5. stdout carries
JSON-RPC; logs go to stderr (and to MT5_BRIDGE_LOG_FILE when set).

The one exception is mt5_place_order, which is armed only when MT5_TRADING_ENABLED=1. It runs
on its own TradingMt5 wrapper (order_exec.py), outside ReadOnlyMt5, and refuses every order
without a stop-loss. While the flag is unset the tool raises before reaching MT5.
"""
from __future__ import annotations

import logging
import os
import sys

from mcp.server.fastmcp import FastMCP

from bridge_service import Mt5Service
from mt5_connection import Mt5Connection
from order_exec import OrderExecutor, TradingGate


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
connection.preload()
service = Mt5Service(connection)
executor = OrderExecutor(connection.raw_module, TradingGate.from_env())
mcp = FastMCP("mt5-readonly")


@mcp.tool()
def mt5_health_check() -> dict:
    """Real MT5 connection status: terminal, broker server, account currency/type. Never fabricated."""
    return service.health()


@mcp.tool()
def mt5_get_account_snapshot() -> dict:
    """Balance, equity, margin, free margin, margin level and account currency. Read-only."""
    return service.account_snapshot()


@mcp.tool()
def mt5_get_symbol_specs(symbol: str) -> dict:
    """Live broker contract specs and an eligibility verdict for trade analysis."""
    return service.symbol_specs(symbol)


@mcp.tool()
def mt5_get_tick(symbol: str) -> dict:
    """Latest Bid/Ask/Last, spread in points, UTC time and freshness."""
    return service.tick(symbol)


@mcp.tool()
def mt5_get_closed_candles(symbol: str, timeframe: str, count: int = 200) -> dict:
    """Completed H4, H1 or M15 candles only (oldest first, UTC) with a data-quality report."""
    return service.closed_candles(symbol, timeframe, count)


@mcp.tool()
def mt5_get_market_snapshot(symbol: str) -> dict:
    """Unified, timestamped H4/H1/M15 + tick + specs bundle with analysis_allowed and hold_reasons."""
    return service.market_snapshot(symbol)


@mcp.tool()
def mt5_poll_state(symbols: list[str] | None = None) -> dict:
    """Lightweight status for the scheduler: last closed H1 candle, tick freshness and spread."""
    return service.poll_state(symbols)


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


@mcp.tool()
def mt5_place_order(
    symbol: str, side: str, volume: float, stop_loss: float, take_profit: float | None = None,
    deviation_points: int = 30,
) -> dict:
    """Place a market order. Armed only when MT5_TRADING_ENABLED=1; refuses every order without a stop-loss.

    This is the only tool that reaches the broker, on its own wrapper outside ReadOnlyMt5, and the
    caller (the desk web page's confirm button) is the only path to it. It never comes from an AI agent.
    """
    return executor.place_order(
        symbol=symbol, side=side, volume=volume, stop_loss=stop_loss,
        take_profit=take_profit, deviation_points=deviation_points,
    )


if __name__ == "__main__":
    # stdio only: no TCP listener and no externally reachable endpoint.
    mcp.run(transport="stdio")
