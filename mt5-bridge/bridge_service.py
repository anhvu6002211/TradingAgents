"""MT5 data layer used by the MCP tools. Read-only: it only reads and calculates hypothetically.

Every payload carries `source` and UTC timestamps so each AI agent can cite where and when the
data came from. When MT5 is disconnected the functions raise Mt5ConnectionError with the real
terminal error; they never return placeholder data.
"""
from __future__ import annotations

import time
import math
from risk_engine import portfolio_available, portfolio_mode
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Any

from analysis_clock import AnalysisClock, MAX_LEAD
from market_analysis import InvalidData, build as build_market_context, compact_market_context, detect
from market_analysis.quality import number, read_bars, timestamp, utc
from market_data import FUTURE_TICK_PROBLEM, TIMEFRAME_SECONDS, build_candles, build_tick, iso_utc, quote_fields
from mt5_connection import ACCOUNT_TRADE_MODES, Mt5Connection
from risk_engine import RiskConfig, RiskConfigError, evaluate_trade_proposal
from symbols import allowed_symbols, asset_class, describe_specs, require_allowed, validate_symbol_name

SOURCE = "MetaTrader 5 terminal via local read-only bridge"
DEFAULT_SNAPSHOT_COUNTS = {"H4": 60, "H1": 72, "M15": 64}
FUTURE_TICK_RETRY_SECONDS = 0.100
# Longest mid-week gap accepted as a scheduled daily break, per asset class (FX has none).
SESSION_BREAK_SECONDS = {"metal": 2 * 3600, "crypto": 2 * 3600}


# Only these locally defined codes may cross the compact Desk boundary.
_CONTEXT_ERRORS = frozenset({
    'INVALID_TIME', 'INVALID_NUMBER', 'INVALID_SPECS', 'INVALID_SPREAD', 'SPREAD_LIMIT',
    'INVALID_TICK_TIME', 'FUTURE_TICK', 'STALE_OR_FUTURE_SNAPSHOT', 'UPSTREAM_QUALITY',
    'INVALID_COLUMNS', 'INVALID_ROW_COUNT', 'INVALID_ROW', 'UNALIGNED_OR_FORMING',
    'UNORDERED_OR_OVERLAPPING', 'INVALID_OHLC', 'INVALID_TICK_VOLUME', 'STALE_BARS',
    'MISMATCHED_CANDLE_TIME', 'MALFORMED_SNAPSHOT', 'INVALID_SYMBOL', 'INVALID_SOURCE',
})


def _context_failure(exc: InvalidData, snapshot: dict, cutoff: float) -> str:
    code = exc.args[0] if len(exc.args) == 1 else None
    if type(code) is not str or code not in _CONTEXT_ERRORS:
        return 'INVALID_DATA'
    if code == 'INVALID_TICK_TIME':
        try:
            age = cutoff - timestamp(snapshot['tick']['time_utc'])
        except (KeyError, TypeError, InvalidData):
            return code
        if age < 0:
            return 'FUTURE_TICK'
        if age > 30:
            return 'STALE_TICK'
    return code


def _desk_hold_reason(snapshot: dict) -> str:
    """Diagnose an already rejected snapshot with bounded candle-gap evidence."""
    for tf in ('H4', 'H1', 'M15'):
        quality = snapshot['timeframes'][tf]['quality']
        if quality.get('missing_bars_intraweek', 0) > 0:
            details = quality.get('gap_details') or []
            missing = next((d for d in details if d.get('kind') == 'MISSING_BARS'), None)
            if missing:
                return (f"DATA_GAP:{tf}:missing={missing['missing']}:{missing['from_utc']}..{missing['to_utc']}")
            return f'DATA_GAP:{tf}:missing={quality["missing_bars_intraweek"]}'
        if not quality['valid']:
            return f'{tf}_INVALID'
        if quality['stale']:
            return f'{tf}_STALE'
    if not snapshot['tick'].get('fresh'):
        return 'TICK_INVALID'
    if not snapshot['specs']['eligible_for_trade_analysis']:
        return 'SPECS_INVALID'
    spread = snapshot['tick'].get('spread_points')
    if spread is None:
        return 'SPREAD_MISSING'
    if spread > snapshot['limits_points']['max_spread']:
        return 'SPREAD_LIMIT'
    return 'HOLD'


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
        if not info.visible:
            raise RuntimeError(f"{symbol} is not visible in Market Watch; read-only mode cannot add it")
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
        currency = (report.get('account') or {}).get('currency')
        report['fee_checks'] = {s: self.fee_check(s, currency) for s in report['enabled_symbols']}
        return report

    def fee_check(self, symbol: str, currency: Any) -> dict:
        require_allowed(symbol)
        try:
            config = self._risk_config(symbol, None)
        except RiskConfigError as exc:
            return {'status': 'BLOCKED', 'reason': str(exc)}
        issue = config.fee_issue(currency)
        if issue and config.costs_currency and isinstance(currency, str) and currency.strip():
            # This message reaches the web UI and event log. Never echo arbitrary input.
            def unit(value):
                code = value.strip().upper()
                return code if len(code) == 3 and code.isascii() and code.isalpha() else '?'

            issue += f' (Desk={unit(config.costs_currency)}, MT5={unit(currency)})'
        return {'status': 'BLOCKED' if issue else 'OK', 'setting': config.costs_setting,
                'reason': issue, 'unit_confirmed': bool(config.costs_currency and isinstance(currency, str)
                                                       and config.costs_currency == currency.strip().upper())}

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

    def tick(self, symbol: str, *, retry_future: bool = False,
             analysis_clock: AnalysisClock | None = None) -> dict[str, Any]:
        """Only explicit analysis calls may wait for a verified lead. Never edit the feed clock."""
        mt5, info = self._symbol(symbol)
        tick = mt5.symbol_info_tick(symbol)
        if tick is None:
            raise RuntimeError(f"No tick for {symbol}: {mt5.last_error()}")
        offset, offset_source = self._offset(symbol)
        now = self.clock()
        if offset is None:
            return {"symbol": symbol, "source": SOURCE, "as_of_utc": iso_utc(now),
                    **quote_fields(tick, float(info.point)), "fresh": False,
                    "problems": [offset_source], "server_utc_offset_source": offset_source}
        config = self._risk_config(symbol, info.point)
        result = build_tick(tick, point=float(info.point), offset_seconds=offset, now_utc=now,
                            max_age_s=config.max_tick_age_seconds)
        if (retry_future and result['problems'] == [FUTURE_TICK_PROBLEM]
                and result['spread_points'] is not None
                and 0 <= result['spread_points'] <= config.max_spread_points):
            lead = -result['age_seconds']
            if (analysis_clock is not None and lead <= MAX_LEAD and analysis_clock.supports(lead, now)):
                # Hold the original observation until its real timestamp. Never advance the
                # clock, rewrite time_utc, or chase successively newer ticks on a busy feed.
                started = time.monotonic()
                time.sleep(lead)
                observed = self.clock()
                elapsed = time.monotonic() - started
                if (lead <= elapsed <= lead + .25 and abs(observed - now - elapsed) <= .015
                        and observed - now >= lead and analysis_clock.supports(lead, observed)):
                    result = build_tick(tick, point=float(info.point), offset_seconds=offset,
                                        now_utc=observed, max_age_s=config.max_tick_age_seconds)
                    now = observed
                    result['analysis_wait_ms'] = round(elapsed * 1000)
            elif round(lead, 6) <= FUTURE_TICK_RETRY_SECONDS:
                # Existing independent reread only; a second future quote still fails.
                time.sleep(FUTURE_TICK_RETRY_SECONDS)
                return self.tick(symbol, retry_future=False)
        return {"symbol": symbol, "source": SOURCE, "as_of_utc": iso_utc(now),
                "server_utc_offset_hours": offset / 3600, "server_utc_offset_source": offset_source,
                "max_spread_points": config.max_spread_points, **result}

    def closed_candles(self, symbol: str, timeframe: str, count: int = 200) -> dict[str, Any]:
        if timeframe not in TIMEFRAME_SECONDS:
            raise ValueError("timeframe must be H4, H1 or M15")
        if not 10 <= int(count) <= 2000:
            raise ValueError("count must be between 10 and 2000")
        mt5, _ = self._symbol(symbol)
        offset, offset_source = self._offset(symbol)
        now = self.clock()
        market = asset_class(symbol)
        session_break = SESSION_BREAK_SECONDS.get(market, 0)
        tf_const = {"H4": mt5.TIMEFRAME_H4, "H1": mt5.TIMEFRAME_H1, "M15": mt5.TIMEFRAME_M15}[timeframe]
        # Position 0 is the forming bar: request from position 1, then re-check closure by time.
        rates = mt5.copy_rates_from_pos(symbol, tf_const, 1, int(count))
        if rates is None:
            raise RuntimeError(f"MT5 returned no {timeframe} history for {symbol}: {mt5.last_error()}")
        candles, quality = build_candles(
            rates, timeframe=timeframe, offset_seconds=offset if offset is not None else 0,
            now_utc=now if offset is not None else now + 14 * 3600,
            max_session_break_seconds=session_break, allow_weekend_gap=market != "crypto",
        )
        # Retry an isolated FX gap once by position. If the identical gap persists,
        # request the exact closed interval by server time. Never splice histories,
        # synthesise a candle or assume a scheduled FX closure from the hour.
        if (market == 'fx' and timeframe == 'M15' and offset is not None
                and quality['missing_bars_intraweek'] == 1 and not quality['stale']
                and len(candles) == int(count) < 2000 and len(rates) == int(count)
                and len(quality['gap_details']) == 1):
            try:
                fresh = mt5.copy_rates_from_pos(symbol, tf_const, 1, int(count) + 1)
                size = len(candles)
                if fresh is not None and len(fresh) in (size, size + 1):
                    reread, check = build_candles(fresh, timeframe=timeframe,
                                                  offset_seconds=offset, now_utc=now)
                    gap = quality['gap_details'][0]
                    if len(reread) == len(fresh) and reread[-size:] == candles:
                        # MT5 range endpoints are inclusive, expressed in the same
                        # server clock as the raw rates. Pin both closed endpoints.
                        start = timestamp(candles[0]['time_utc']) + offset
                        end = timestamp(candles[-1]['time_utc']) + offset
                        fresh = mt5.copy_rates_range(symbol, tf_const,
                                                     datetime.fromtimestamp(start, timezone.utc),
                                                     datetime.fromtimestamp(end, timezone.utc))
                        if fresh is not None and len(fresh) == size + 1:
                            reread, check = build_candles(fresh, timeframe=timeframe,
                                                          offset_seconds=offset, now_utc=now)
                    if (fresh is not None and len(fresh) == size + 1
                            and check['valid'] and not check['stale'] and not check['gap_details']
                            and len(reread) == size + 1
                            and reread[0] == candles[0] and reread[-1] == candles[-1]
                            and [bar for bar in reread if not gap['from_utc'] < bar['time_utc'] < gap['to_utc']] == candles):
                        candles, quality = build_candles(fresh[1:], timeframe=timeframe,
                                                         offset_seconds=offset, now_utc=now)
            except (AttributeError, RuntimeError, ValueError, TypeError, OSError, OverflowError):
                pass  # Keep the original blocking DATA_GAP and its UTC evidence.
        if offset is None:
            # Without a trustworthy clock the candles cannot be dated or checked for staleness.
            quality["valid"] = False
            quality["stale"] = True
            quality["errors"].append(f"server time offset unknown: {offset_source}")
            for c in candles:
                c["time_server"] = c.pop("time_utc")
        return {"symbol": symbol, "timeframe": timeframe, "source": SOURCE,
                "as_of_utc": iso_utc(now), "server_utc_offset_hours": None if offset is None else offset / 3600,
                "server_utc_offset_source": offset_source, "quality": quality,
                "count": len(candles), "candles": candles}

    def _portfolio_stop_risk(self, mt, p, currency, deals):
        # Include the same stressed exit and round-trip costs as a new order.
        try:
            info = mt.symbol_info(p.symbol)
            tick = self.tick(p.symbol)
            cfg = self._risk_config(p.symbol, info.point)
            if (not deals or cfg.fee_issue(currency) or tick['fresh'] is not True
                    or p.type not in (mt.ORDER_TYPE_BUY, mt.ORDER_TYPE_SELL)
                    or not all(math.isfinite(v) and v > 0 for v in (p.volume, p.price_open, p.sl, info.point))
                    or not math.isfinite(p.swap) or not 0 <= tick['spread_points'] < math.inf):
                return None
            sign = 1 if p.type == mt.ORDER_TYPE_BUY else -1
            if sign * (tick['bid' if sign == 1 else 'ask'] - p.sl) <= 0:
                return None
            stop = p.sl - sign * info.point * (cfg.slippage_points + tick['spread_points'])
            pl = mt.order_calc_profit(p.type, p.symbol, p.volume, p.price_open, stop)
            paid = sum(abs(x.commission) + abs(x.fee) for x in deals)
            if not all(math.isfinite(x) for x in (paid, pl, stop)) or stop <= 0:
                return None
            return max(0.0, -pl) + max(cfg.costs_per_lot * p.volume, paid) + max(0.0, -p.swap)
        except (ArithmeticError, AttributeError, KeyError, TypeError, ValueError, RuntimeError):
            return None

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
            deals = mt5.history_deals_get(position=p.identifier if portfolio_mode() else p.ticket)
            if portfolio_mode():
                risk = self._portfolio_stop_risk(mt5, p, account.currency if account else None, deals)
            if deals is not None:
                commission = float(sum(float(getattr(d, "commission", 0) or 0) + float(getattr(d, "fee", 0) or 0)
                                       for d in deals))
            rows.append({
                "ticket": int(p.ticket), "identifier": getattr(p, "identifier", None),
                "symbol": p.symbol, "direction": "BUY" if buy else "SELL",
                "volume": float(p.volume), "open_price": float(p.price_open),
                "current_price": float(p.price_current),
                "magic": int(p.magic),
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
        if portfolio_mode() and (positions['account_currency'] != account['currency'] or
                not portfolio_available(symbol, [p['symbol'] for p in positions['positions']])):
            return {'symbol': symbol, 'decision': 'HOLD', 'approved': False, 'volume': None,
                    'checks': [{'check': 'portfolio_exposure', 'passed': False, 'detail': 'occupied or invalid roster'}],
                    'reasons': ['occupied or invalid roster']}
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
            config=config, profit_for=profit_for, margin_for=margin_for, clock=self.clock,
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

    def market_snapshot(self, symbol: str, counts: dict[str, int] | None = None, *,
                        analysis_clock: AnalysisClock | None = None) -> dict[str, Any]:
        """One timestamped bundle for the agents: H4/H1/M15 closed candles, tick, specs and verdict."""
        counts = {**DEFAULT_SNAPSHOT_COUNTS, **(counts or {})}
        specs = self.symbol_specs(symbol)
        tick = self.tick(symbol, retry_future=True, analysis_clock=analysis_clock)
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
            if q.get("missing_bars_intraweek", 0) > 0:
                details = q.get("gap_details") or []
                missing = next((d for d in details if d.get("kind") == "MISSING_BARS"), None)
                suffix = (f" {missing['from_utc']}..{missing['to_utc']}" if missing else "")
                reasons.append(f"{tf} data gap: {q['missing_bars_intraweek']} missing bar(s){suffix}")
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

    def market_context(self, symbol: str, counts: dict[str, int] | None = None, *,
                       _desk_diagnostics: bool = False, analysis_clock: AnalysisClock | None = None) -> dict[str, Any]:
        """Read-only: market_snapshot plus a derived market_context. Never alters the snapshot itself."""
        snapshot = (self.market_snapshot(symbol, counts) if analysis_clock is None else
                    self.market_snapshot(symbol, counts, analysis_clock=analysis_clock))
        if not snapshot["analysis_allowed"]:
            # Upstream hold: the analysis engine is not called at all.
            context = {"status": "UNAVAILABLE", "reason": "UPSTREAM_HOLD"}
        else:
            cutoff = self.clock()
            try:
                context = build_market_context(snapshot, cutoff=cutoff)
            except InvalidData as exc:
                reason = _context_failure(exc, snapshot, cutoff) if _desk_diagnostics else 'INVALID_DATA'
                context = {"status": "UNAVAILABLE", "reason": reason}
        return {**snapshot, "market_context": context}

    def desk_context(self, symbol: str, *, analysis_clock: AnalysisClock | None = None) -> dict:
        """One read. Never forward the snapshot, account, free text or prior observations."""
        bundle = self.market_context(symbol, _desk_diagnostics=True, analysis_clock=analysis_clock)
        unavailable = {'schema_version': 1, 'status': 'UNAVAILABLE'}
        if not bundle['analysis_allowed']:
            return {**unavailable, 'reason': _desk_hold_reason(bundle)}
        context = bundle['market_context']
        if context.get('status') == 'UNAVAILABLE':
            code = context.get('reason')
            if type(code) is not str or code not in _CONTEXT_ERRORS | {'STALE_TICK'}:
                code = 'INVALID_DATA'
            return {**unavailable, 'reason': code}
        try:
            now = self.clock()
            compact = compact_market_context(context, cutoff=now)
            if compact['status'] != 'OK':
                return compact
            as_of = timestamp(compact['as_of_utc'])
            bars = read_bars(bundle['timeframes']['M15'], 'M15', as_of, now)
            vwap = None
            watches = []
            if compact['m15_profile']['status'] == 'OK':
                vwap = number(context['m15_profile']['tick_weighted_vwap'], positive=True)
                watches = detect(bars, bundle['specs']['trade_tick_size'])
            expires = min(timestamp(context['quote']['time_utc']) + 30,
                          *(timestamp(compact['regime'][tf]['as_of_utc']) + seconds + 180
                            for tf, seconds in TIMEFRAME_SECONDS.items() if tf in bundle['timeframes']))
            if self.clock() > expires:
                return {**unavailable, 'reason': 'STALE'}
            return {**compact, 'expires_utc': utc(expires), 'm15_tick_vwap': vwap, 'watchlist': watches}
        except InvalidData as exc:
            return {**unavailable, 'reason': _context_failure(exc, bundle, now)}
        except (ValueError, KeyError, TypeError, ArithmeticError, OSError):
            return {**unavailable, 'reason': 'CONTEXT_PROJECTION_FAILED'}

    def poll_state(self, symbols: list[str] | None = None, *,
                   analysis_clock: AnalysisClock | None = None) -> dict[str, Any]:
        """Cheap per-symbol status for the Balanced scheduler (no AI involved)."""
        symbols = symbols or list(allowed_symbols())
        out: dict[str, Any] = {}
        currency = getattr(self.conn.ensure().account_info(), 'currency', None)
        for symbol in symbols:
            try:
                fee = self.fee_check(symbol, currency)
                # Fee readiness governs trading, not whether market data can be analyzed.
                h1 = self.closed_candles(symbol, "H1", 10)
                tick = self.tick(symbol, retry_future=True, analysis_clock=analysis_clock)
                last = h1["candles"][-1] if h1["candles"] else {}
                problems = [*h1["quality"]["errors"], *(tick.get("problems") or [])]
                # Freshness and cost are independent. Use the same symbol-specific limit as the snapshot.
                if tick.get("fresh"):
                    spread, limit = tick["spread_points"], tick["max_spread_points"]
                    if spread > limit:
                        problems.append(f"spread {spread} points exceeds limit {limit:g}")
                out[symbol] = {
                    "ok": True, "fee_check": fee,
                    "last_closed_h1_open_utc": h1["quality"]["last_closed_open_utc"],
                    "last_closed_h1_high": last.get("high"), "last_closed_h1_low": last.get("low"),
                    "h1_valid": h1["quality"]["valid"], "h1_stale": h1["quality"]["stale"],
                    "tick_fresh": bool(tick.get("fresh")), "spread_points": tick.get("spread_points"),
                    "bid": tick.get("bid"), "ask": tick.get("ask"), "tick_time_utc": tick.get("time_utc"),
                    "problems": problems,
                }
            except Exception as exc:  # noqa: BLE001 - report, never fabricate
                out[symbol] = {"ok": False, "error": str(exc)}
        return {"source": SOURCE, "as_of_utc": iso_utc(self.clock()), "symbols": out}
