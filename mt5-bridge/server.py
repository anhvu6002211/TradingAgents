"""Local stdio MCP bridge for MetaTrader 5. Read-only by design."""
from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any

from mcp.server.fastmcp import FastMCP
from risk_engine import calculate_position_size

mcp = FastMCP("mt5-readonly")
_mt5 = None


def _terminal():
    global _mt5
    if _mt5 is None:
        try:
            import MetaTrader5 as mt5
        except ImportError as exc:
            raise RuntimeError("MetaTrader5 Python package is not installed in this Windows environment.") from exc
        terminal_path = os.environ.get("MT5_TERMINAL_PATH")
        initialized = mt5.initialize(terminal_path) if terminal_path else mt5.initialize()
        if not initialized:
            raise RuntimeError(f"MT5 initialize failed: {mt5.last_error()}")
        _mt5 = mt5
    return _mt5


def _require_symbol(symbol: str):
    if not symbol or len(symbol) > 32:
        raise ValueError("Invalid symbol")
    mt5 = _terminal()
    info = mt5.symbol_info(symbol)
    if info is None:
        raise RuntimeError(f"Unknown MT5 symbol: {symbol}")
    if not info.visible and not mt5.symbol_select(symbol, True):
        raise RuntimeError(f"Cannot select MT5 symbol: {symbol}")
    return mt5, info


def _plain(value: Any):
    if hasattr(value, "_asdict"):
        return {key: _plain(item) for key, item in value._asdict().items()}
    if isinstance(value, (tuple, list)):
        return [_plain(item) for item in value]
    if hasattr(value, "item"):
        return value.item()
    return value


@mcp.tool()
def mt5_get_closed_candles(symbol: str, timeframe: str, count: int = 200) -> dict:
    """Read only completed H4, H1 or M15 candles, oldest first."""
    if timeframe not in {"H4", "H1", "M15"}:
        raise ValueError("timeframe must be H4, H1 or M15")
    if not 10 <= count <= 2000:
        raise ValueError("count must be between 10 and 2000")
    mt5, _ = _require_symbol(symbol)
    tf = {"H4": mt5.TIMEFRAME_H4, "H1": mt5.TIMEFRAME_H1, "M15": mt5.TIMEFRAME_M15}[timeframe]
    # Position 0 is the forming candle. Start at 1 to exclude it.
    rates = mt5.copy_rates_from_pos(symbol, tf, 1, count)
    if rates is None or len(rates) < 10:
        raise RuntimeError(f"Insufficient candle history: {mt5.last_error()}")
    candles = []
    for row in rates:
        candles.append({
            "time": datetime.fromtimestamp(int(row["time"]), tz=timezone.utc).isoformat(),
            "open": float(row["open"]), "high": float(row["high"]),
            "low": float(row["low"]), "close": float(row["close"]),
            "tick_volume": int(row["tick_volume"]),
            "spread_points": int(row["spread"]),
            "real_volume": int(row["real_volume"]),
            "closed": True,
        })
    return {"symbol": symbol, "timeframe": timeframe, "candles": candles,
            "count": len(candles), "source_time": datetime.now(timezone.utc).isoformat()}


@mcp.tool()
def mt5_get_tick(symbol: str) -> dict:
    """Read the latest Bid/Ask tick and its timestamp."""
    mt5, _ = _require_symbol(symbol)
    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        raise RuntimeError(f"No tick available: {mt5.last_error()}")
    return {"symbol": symbol, "bid": float(tick.bid), "ask": float(tick.ask),
            "last": float(tick.last), "time": datetime.fromtimestamp(
                int(tick.time), tz=timezone.utc).isoformat(),
            "spread": float(tick.ask - tick.bid)}


@mcp.tool()
def mt5_get_symbol_specs(symbol: str) -> dict:
    """Read broker contract, tick and volume specifications for a symbol."""
    _, info = _require_symbol(symbol)
    fields = ("name", "description", "digits", "point", "trade_tick_size",
              "trade_tick_value", "trade_tick_value_profit", "trade_tick_value_loss",
              "trade_contract_size", "volume_min", "volume_max", "volume_step",
              "currency_base", "currency_profit", "currency_margin", "trade_mode",
              "trade_stops_level", "trade_freeze_level")
    return {field: _plain(getattr(info, field, None)) for field in fields} | {"symbol": symbol}


@mcp.tool()
def mt5_get_account_snapshot() -> dict:
    """Read account balance, equity, free margin and account currency."""
    mt5 = _terminal()
    account = mt5.account_info()
    if account is None:
        raise RuntimeError(f"Cannot read MT5 account: {mt5.last_error()}")
    return {key: _plain(getattr(account, key, None)) for key in
            ("currency", "balance", "equity", "profit",
             "margin", "margin_free", "margin_level", "leverage", "trade_allowed")}


def _read_open_positions(mt5) -> dict:
    positions = mt5.positions_get()
    if positions is None:
        raise RuntimeError(f"Cannot read MT5 positions: {mt5.last_error()}")
    rows = []
    for position in positions:
        side = "buy" if position.type == mt5.POSITION_TYPE_BUY else "sell"
        risk = None
        if position.sl and position.sl > 0:
            calculated = mt5.order_calc_profit(position.type, position.symbol, position.volume,
                                               position.price_open, position.sl)
            risk = max(0.0, -float(calculated)) if calculated is not None else None
        rows.append({
            "ticket": int(position.ticket), "symbol": position.symbol, "side": side,
            "volume": float(position.volume), "open_price": float(position.price_open),
            "current_price": float(position.price_current), "stop_loss": float(position.sl),
            "take_profit": float(position.tp), "profit": float(position.profit),
            "swap": float(position.swap), "risk_to_stop_account_currency": risk,
            "risk_known": risk is not None,
        })
    return {"positions": rows, "count": len(rows)}


@mcp.tool()
def mt5_get_open_positions() -> dict:
    """Read open positions and estimate stop-loss risk. Positions without SL are marked unknown."""
    return _read_open_positions(_terminal())


@mcp.tool()
def mt5_calculate_profit(symbol: str, side: str, volume: float,
                         entry_price: float, exit_price: float) -> dict:
    """Calculate hypothetical P/L in account currency. This does not place or modify an order."""
    if side not in {"buy", "sell"} or volume <= 0 or entry_price <= 0 or exit_price <= 0:
        raise ValueError("Invalid side, volume or price")
    mt5, _ = _require_symbol(symbol)
    order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
    profit = mt5.order_calc_profit(order_type, symbol, volume, entry_price, exit_price)
    if profit is None:
        raise RuntimeError(f"MT5 profit calculation failed: {mt5.last_error()}")
    account = mt5.account_info()
    if account is None:
        raise RuntimeError("Cannot read account currency")
    return {"symbol": symbol, "side": side, "volume": volume,
            "entry_price": entry_price, "exit_price": exit_price,
            "profit_account_currency": float(profit), "account_currency": account.currency}


@mcp.tool()
def mt5_calculate_position_size(symbol: str, side: str,
                                entry_price: float, stop_loss_price: float) -> dict:
    """Calculate a risk-capped volume from live account, broker specs and open positions.

    Risk percentages and per-lot cost allowance are operator environment settings, never AI inputs.
    This function calculates only; it cannot submit or modify orders.
    """
    if side not in {"buy", "sell"} or entry_price <= 0 or stop_loss_price <= 0:
        raise ValueError("Invalid side or price")
    if (side == "buy" and stop_loss_price >= entry_price) or (
        side == "sell" and stop_loss_price <= entry_price
    ):
        raise ValueError("Stop loss is on the wrong side of the entry")
    mt5, info = _require_symbol(symbol)
    account = mt5.account_info()
    if account is None:
        raise RuntimeError("Cannot read MT5 account")
    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        raise RuntimeError("No live tick available; refusing position sizing")
    tick_age = datetime.now(timezone.utc).timestamp() - float(tick.time)
    max_tick_age = float(os.environ.get("MT5_MAX_TICK_AGE_SECONDS", "30"))
    if tick_age < -5 or tick_age > max_tick_age:
        raise RuntimeError(f"MT5 tick is stale ({tick_age:.1f}s); refusing position sizing")
    point = float(info.point)
    if point <= 0:
        raise RuntimeError("Invalid broker point size; refusing position sizing")
    current_price = float(tick.ask if side == "buy" else tick.bid)
    entry_deviation_points = abs(entry_price - current_price) / point
    max_entry_deviation = float(os.environ.get("MT5_MAX_ENTRY_DEVIATION_POINTS", "30"))
    if entry_deviation_points > max_entry_deviation:
        raise RuntimeError(
            f"Entry is {entry_deviation_points:.1f} points from market; "
            f"limit is {max_entry_deviation:.1f} points"
        )
    order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
    probe_volume = max(float(info.volume_min), min(1.0, float(info.volume_max)))
    probe_pl = mt5.order_calc_profit(order_type, symbol, probe_volume, entry_price, stop_loss_price)
    if probe_pl is None or float(probe_pl) >= 0:
        raise RuntimeError(f"Cannot calculate a valid stop loss: {mt5.last_error()}")
    loss_per_lot = abs(float(probe_pl)) / probe_volume
    positions = _read_open_positions(mt5)["positions"]
    existing_risks = [row["risk_to_stop_account_currency"] for row in positions]
    per_trade_pct = float(os.environ.get("MT5_PER_TRADE_RISK_PCT", "0.01"))
    max_total_pct = float(os.environ.get("MT5_MAX_TOTAL_RISK_PCT", "0.02"))
    costs_per_lot = float(os.environ.get("MT5_ESTIMATED_COSTS_PER_LOT", "0"))
    result = calculate_position_size(
        balance=float(account.balance),
        per_trade_risk_pct=per_trade_pct,
        max_total_risk_pct=max_total_pct,
        loss_per_lot=loss_per_lot,
        costs_per_lot=costs_per_lot,
        volume_min=float(info.volume_min),
        volume_max=float(info.volume_max),
        volume_step=float(info.volume_step),
        existing_position_risks=existing_risks,
    )
    return {
        "symbol": symbol, "side": side, "entry_price": entry_price,
        "stop_loss_price": stop_loss_price, "current_market_price": current_price,\n        "entry_deviation_points": entry_deviation_points, "tick_age_seconds": tick_age,\n        "account_currency": account.currency,
        "balance": float(account.balance), "loss_per_lot": loss_per_lot,
        "estimated_costs_per_lot": costs_per_lot,
        "risk_settings": {"per_trade_pct": per_trade_pct, "max_total_pct": max_total_pct},
        "decision": result,
    }


if __name__ == "__main__":
    # stdio only: no TCP listener and no externally reachable endpoint.
    mcp.run(transport="stdio")
