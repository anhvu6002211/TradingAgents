"""MT5 data layer used by the MCP tools. Read-only: it only reads and calculates hypothetically.

Every payload carries `source` and UTC timestamps so each AI agent can cite where and when the
data came from. When MT5 is disconnected the functions raise Mt5ConnectionError with the real
terminal error; they never return placeholder data.
"""
from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from market_data import TIMEFRAME_SECONDS, build_candles, build_tick, iso_utc
from mt5_connection import ACCOUNT_TRADE_MODES, Mt5Connection
from risk_engine import RiskConfig, evaluate_trade_proposal
from symbols import allowed_symbols, asset_class, describe_specs, require_allowed, validate_symbol_name

SOURCE = "MetaTrader 5 terminal via local read-only bridge"
DEFAULT_SNAPSHOT_COUNTS = {"H4": 60, "H1": 72, "M15": 64}
# Longest mid-week gap accepted as a scheduled daily break, per asset class (FX has none).
SESSION_BREAK_SECONDS = {"metal": 2 * 3600, "crypto": 2 * 3600}


class Mt5Service:
    def __init__(self, connection: Mt5Connection, clock: Callable[[], float] = time.time) -> None:
        self.conn = connection
        self.clock = clock

    # ---- helpers ---------------------------------------------------------------------------

    def _symbol(self, symbol: str, *, analysis: bool = True):
        require_allowed(symbol) if analysis else validate_symbol_name(symbol)
        mt5 = self.conn.ensure()
        info = mt5.symbol_info(symbol)
        if info is None:
            raise RuntimeError(f"Symbol {symbol} does not exist on this broker: {mt5.last_error()}")
        if not info.visible and not mt5.symbol_select(symbol, True):
            raise RuntimeError(f"Cannot add {symbol} to Market Watch: {mt5.last_error()}")
        return mt5, info

    def _offset(self, symbol: str) -> tuple[int | None, str]:
        probes = [symbol, *[s for s in allowed_symbols() if s != symbol]]
        return self.conn.server_utc_offset(probes)

    def _risk_config(self, symbol: str, point: Any) -> RiskConfig:
        return RiskConfig.for_symbol(symbol, float(point) if isinstance(point, (int, float)) else None)

    # ---- tools -----------------------------------------------------------------------------

    def health(self) -> dict[str, Any]:
        report = self.conn.health()
        report["enabled_symbols"] = list(allowed_symbols())
        return report

    def account_snapshot(self) -> dict[str, Any]:
        mt5 = self.conn.ensure()
        a = mt5.account_info()
        if a is None:
            raise RuntimeError(f"Cannot read MT5 account: {mt5.last_error()}")
        # The login number is deliberately omitted: it is not needed for analysis.
        return {
            "source": SOURCE, "as_of_utc": iso_utc(self.clock()),
            "broker": a.company, "server": a.server, "currency": a.currency,
            "account_type": ACCOUNT_TRADE_MODES.get(a.trade_mode, "unknown"),
            "balance": float(a.balance), "equity": float(a.equity),
            "margin": float(a.margin), "margin_free": float(a.margin_free),
            "margin_level_pct": float(a.margin_level) if a.margin else None,
            "floating_profit": float(a.profit), "leverage": int(a.leverage),
        }

    def symbol_specs(self, symbol: str) -> dict[str, Any]:
        # Specs may be inspected for any symbol, including ones outside MT5_ALLOWED_SYMBOLS.
        _, info = self._symbol(symbol, analysis=False)
        specs = describe_specs(info)
        enabled = symbol in allowed_symbols()
        if not enabled:
            specs["eligible_for_trade_analysis"] = False
            specs["eligibility_problems"] = [*specs["eligibility_problems"], "symbol not in MT5_ALLOWED_SYMBOLS"]
        return {"symbol": symbol, "source": SOURCE, "as_of_utc": iso_utc(self.clock()),
                "analysis_enabled": enabled, **specs}

    def tick(self, symbol: str) -> dict[str, Any]:
        mt5, info = self._symbol(symbol)
        tick = mt5.symbol_info_tick(symbol)
        if tick is None:
            raise RuntimeError(f"No tick for {symbol}: {mt5.last_error()}")
        offset, offset_source = self._offset(symbol)
        now = self.clock()
        if offset is None:
            return {"symbol": symbol, "source": SOURCE, "as_of_utc": iso_utc(now),
                    "bid": float(tick.bid), "ask": float(tick.ask), "fresh": False,
                    "spread_points": round((tick.ask - tick.bid) / info.point) if info.point else None,
                    "problems": [offset_source], "server_utc_offset_source": offset_source}
        result = build_tick(tick, point=float(info.point), offset_seconds=offset, now_utc=now,
                            max_age_s=self._risk_config(symbol, info.point).max_tick_age_seconds)
        return {"symbol": symbol, "source": SOURCE, "as_of_utc": iso_utc(now),
                "server_utc_offset_hours": offset / 3600, "server_utc_offset_source": offset_source,
                **result}

    def closed_candles(self, symbol: str, timeframe: str, count: int = 200) -> dict[str, Any]:
        if timeframe not in TIMEFRAME_SECONDS:
            raise ValueError("timeframe must be H4, H1 or M15")
        if not 10 <= int(count) <= 2000:
            raise ValueError("count must be between 10 and 2000")
        mt5, _ = self._symbol(symbol)
        offset, offset_source = self._offset(symbol)
        now = self.clock()
        session_break = SESSION_BREAK_SECONDS.get(asset_class(symbol), 0)
        tf_const = {"H4": mt5.TIMEFRAME_H4, "H1": mt5.TIMEFRAME_H1, "M15": mt5.TIMEFRAME_M15}[timeframe]
        # Position 0 is the forming bar: request from position 1, then re-check closure by time.
        rates = mt5.copy_rates_from_pos(symbol, tf_const, 1, int(count))
        if rates is None:
            raise RuntimeError(f"MT5 returned no {timeframe} history for {symbol}: {mt5.last_error()}")
        if offset is None:
            # Without a trustworthy clock the candles cannot be dated or checked for staleness.
            candles, quality = build_candles(rates, timeframe=timeframe, offset_seconds=0, now_utc=now + 14 * 3600,
                                             max_session_break_seconds=session_break)
            quality["valid"] = False
            quality["stale"] = True
            quality["errors"].append(f"server time offset unknown: {offset_source}")
            for c in candles:
                c["time_server"] = c.pop("time_utc")
        else:
            candles, quality = build_candles(rates, timeframe=timeframe, offset_seconds=offset, now_utc=now,
                                             max_session_break_seconds=session_break)
        return {"symbol": symbol, "timeframe": timeframe, "source": SOURCE,
                "as_of_utc": iso_utc(now), "server_utc_offset_hours": None if offset is None else offset / 3600,
                "server_utc_offset_source": offset_source, "quality": quality,
                "count": len(candles), "candles": candles}

    def open_positions(self) -> dict[str, Any]:
        mt5 = self.conn.ensure()
        positions = mt5.positions_get()
        if positions is None:
            raise RuntimeError(f"Cannot read MT5 positions: {mt5.last_error()}")
        account = mt5.account_info()
        rows, warnings = [], []
        for p in positions:
            buy = p.type == mt5.POSITION_TYPE_BUY
            risk = None
            if p.sl and p.sl > 0:
                order_type = mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL
                pl = mt5.order_calc_profit(order_type, p.symbol, p.volume, p.price_open, p.sl)
                risk = max(0.0, -float(pl)) if pl is not None else None
                if pl is None:
                    warnings.append(f"#{p.ticket} {p.symbol}: cannot calculate stop-loss risk")
            else:
                warnings.append(f"#{p.ticket} {p.symbol}: NO STOP-LOSS - maximum risk is unknown, not zero")
            commission = None
            deals = mt5.history_deals_get(position=p.ticket)
            if deals is not None:
                commission = float(sum(float(getattr(d, "commission", 0) or 0) + float(getattr(d, "fee", 0) or 0)
                                       for d in deals))
            rows.append({
                "ticket": int(p.ticket), "symbol": p.symbol, "direction": "BUY" if buy else "SELL",
                "volume": float(p.volume), "open_price": float(p.price_open),
                "current_price": float(p.price_current),
                "stop_loss": float(p.sl) if p.sl else None, "take_profit": float(p.tp) if p.tp else None,
                "floating_profit": float(p.profit), "swap": float(p.swap),
                "commission": commission, "commission_known": commission is not None,
                "risk_to_stop_account_currency": risk, "risk_known": risk is not None,
            })
        known = [r["risk_to_stop_account_currency"] for r in rows if r["risk_known"]]
        return {
            "source": SOURCE, "as_of_utc": iso_utc(self.clock()),
            "account_currency": account.currency if account else None,
            "count": len(rows), "positions": rows,
            "total_known_risk": float(sum(known)),
            "unknown_risk_count": sum(1 for r in rows if not r["risk_known"]),
            "warnings": warnings,
        }

    def calculate_profit(self, symbol: str, side: str, volume: float, entry_price: float,
                         exit_price: float) -> dict[str, Any]:
        if side not in {"buy", "sell"} or volume <= 0 or entry_price <= 0 or exit_price <= 0:
            raise ValueError("Invalid side, volume or price")
        mt5, _ = self._symbol(symbol)
        order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        profit = mt5.order_calc_profit(order_type, symbol, volume, entry_price, exit_price)
        if profit is None:
            raise RuntimeError(f"MT5 profit calculation failed: {mt5.last_error()}")
        account = mt5.account_info()
        return {"symbol": symbol, "side": side, "volume": volume, "entry_price": entry_price,
                "exit_price": exit_price, "profit_account_currency": float(profit),
                "account_currency": account.currency if account else None,
                "source": SOURCE + " (order_calc_profit, hypothetical)", "as_of_utc": iso_utc(self.clock())}

    def position_size(self, symbol: str, side: str, entry_price: float, stop_loss_price: float) -> dict[str, Any]:
        require_allowed(symbol)
        specs = self.symbol_specs(symbol)
        config = self._risk_config(symbol, specs.get("point"))
        tick = self.tick(symbol)
        account = self.account_snapshot()
        positions = self.open_positions()
        mt5 = self.conn.ensure()
        order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL

        def profit_for(volume: float, exit_price: float) -> float | None:
            value = mt5.order_calc_profit(order_type, symbol, volume, entry_price, exit_price)
            return None if value is None else float(value)

        def margin_for(volume: float) -> float | None:
            value = mt5.order_calc_margin(order_type, symbol, volume, entry_price)
            return None if value is None else float(value)

        result = evaluate_trade_proposal(
            side=side, entry_price=entry_price, stop_loss_price=stop_loss_price, specs=specs,
            tick=tick, account=account,
            existing_position_risks=[p["risk_to_stop_account_currency"] for p in positions["positions"]],
            config=config, profit_for=profit_for, margin_for=margin_for,
        )
        return {
            "symbol": symbol, "side": side, "entry_price": entry_price, "stop_loss_price": stop_loss_price,
            "account_currency": account["currency"], "account_type": account["account_type"],
            "balance": account["balance"], "equity": account["equity"],
            "existing_known_risk": positions["total_known_risk"],
            "positions_with_unknown_risk": positions["unknown_risk_count"],
            "tick": {k: tick.get(k) for k in ("bid", "ask", "spread_points", "time_utc", "age_seconds", "fresh")},
            "swap_per_lot_info": {"mode": specs.get("swap_mode"), "long": specs.get("swap_long"),
                                  "short": specs.get("swap_short"),
                                  "note": "Swap is excluded from stop-loss risk; relevant only if held past rollover."},
            "source": SOURCE + " + deterministic risk engine", "as_of_utc": iso_utc(self.clock()),
            **result,
        }

    def market_snapshot(self, symbol: str, counts: dict[str, int] | None = None) -> dict[str, Any]:
        """One timestamped bundle for the agents: H4/H1/M15 closed candles, tick, specs and verdict."""
        counts = {**DEFAULT_SNAPSHOT_COUNTS, **(counts or {})}
        specs = self.symbol_specs(symbol)
        tick = self.tick(symbol)
        series = {tf: self.closed_candles(symbol, tf, counts[tf]) for tf in ("H4", "H1", "M15")}
        reasons: list[str] = []
        if not specs["eligible_for_trade_analysis"]:
            reasons.append("symbol specs: " + "; ".join(specs["eligibility_problems"]))
        if not tick.get("fresh"):
            reasons.append("tick: " + "; ".join(tick.get("problems") or ["not fresh"]))
        config = self._risk_config(symbol, specs.get("point"))
        max_spread = config.max_spread_points
        if tick.get("spread_points") is None or tick["spread_points"] > max_spread:
            reasons.append(f"spread {tick.get('spread_points')} points exceeds limit {max_spread:g}")
        for tf, data in series.items():
            q = data["quality"]
            if not q["valid"]:
                reasons.append(f"{tf} data invalid: " + "; ".join(q["errors"]))
            if q["stale"]:
                reasons.append(f"{tf} data stale (last close {q['last_closed_close_utc']})")
        return {
            "symbol": symbol, "asset_class": asset_class(symbol), "source": SOURCE,
            "as_of_utc": iso_utc(self.clock()),
            "analysis_allowed": not reasons,
            "hold_reasons": reasons,
            "instruction": "If analysis_allowed is false the only valid decision is HOLD; cite hold_reasons.",
            "tick": tick,
            "limits_points": {"max_spread": config.max_spread_points, "slippage": config.slippage_points,
                              "max_entry_deviation": config.max_entry_deviation_points},
            "specs": {k: specs.get(k) for k in ("digits", "point", "trade_tick_size", "trade_tick_value",
                                                "trade_contract_size", "volume_min", "volume_max",
                                                "volume_step", "trade_stops_level", "trade_freeze_level",
                                                "currency_base", "currency_profit", "currency_margin",
                                                "trade_mode_name", "eligible_for_trade_analysis")},
            "timeframes": {
                tf: {"quality": d["quality"],
                     "columns": ["time_utc", "open", "high", "low", "close", "tick_volume", "spread_points"],
                     "rows": [[c.get("time_utc", c.get("time_server")), c["open"], c["high"], c["low"],
                               c["close"], c["tick_volume"], c["spread_points"]] for c in d["candles"]]}
                for tf, d in series.items()
            },
        }

    def poll_state(self, symbols: list[str] | None = None) -> dict[str, Any]:
        """Cheap per-symbol status for the Balanced scheduler (no AI involved)."""
        symbols = symbols or list(allowed_symbols())
        out: dict[str, Any] = {}
        for symbol in symbols:
            try:
                h1 = self.closed_candles(symbol, "H1", 10)
                tick = self.tick(symbol)
                last = h1["candles"][-1] if h1["candles"] else {}
                out[symbol] = {
                    "ok": True,
                    "last_closed_h1_open_utc": h1["quality"]["last_closed_open_utc"],
                    "last_closed_h1_high": last.get("high"), "last_closed_h1_low": last.get("low"),
                    "h1_valid": h1["quality"]["valid"], "h1_stale": h1["quality"]["stale"],
                    "tick_fresh": bool(tick.get("fresh")), "spread_points": tick.get("spread_points"),
                    "bid": tick.get("bid"), "ask": tick.get("ask"), "tick_time_utc": tick.get("time_utc"),
                    "problems": [*h1["quality"]["errors"], *(tick.get("problems") or [])],
                }
            except Exception as exc:  # noqa: BLE001 - report, never fabricate
                out[symbol] = {"ok": False, "error": str(exc)}
        return {"source": SOURCE, "as_of_utc": iso_utc(self.clock()), "symbols": out}
