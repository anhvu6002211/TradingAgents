"""Deterministic position sizing. No broker order functions are used."""
from __future__ import annotations

import math
import os
from collections.abc import Callable
from dataclasses import asdict, dataclass, replace
from decimal import Decimal, ROUND_DOWN
from typing import Any

from market_analysis.quality import timestamp
from symbols import asset_class, env_suffix, SCANNER_DESK_SYMBOLS


MAX_RISK = 0.01
PORTFOLIO_CAP = 0.04
PORTFOLIO_SYMBOLS = ('EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc')


# Secondary entries are opt-in. The original four-v1 roster never expands.
TOP1_PORTFOLIO = tuple(s for s in SCANNER_DESK_SYMBOLS if s not in ('ETHUSDc', 'XAGUSDc'))


def scanner_portfolio() -> bool:
    return (os.getenv('MT5_DESK_PORTFOLIO') == 'four-top1-v1'
            and os.getenv('MT5_ALLOWED_SYMBOLS') == ','.join(SCANNER_DESK_SYMBOLS)
            and os.getenv('MT5_COSTS_CURRENCY') == 'VNC')


def portfolio_roster():
    return TOP1_PORTFOLIO if scanner_portfolio() and portfolio_mode() else PORTFOLIO_SYMBOLS


def portfolio_mode() -> bool:
    # Both pins must agree. All other clients keep the original one-position rule.
    return ((scanner_portfolio() or (os.getenv('MT5_DESK_PORTFOLIO') == 'four-v1'
            and os.getenv('MT5_ALLOWED_SYMBOLS') == ','.join((*PORTFOLIO_SYMBOLS, 'ETHUSDc'))))
            and os.getenv('MT5_MAX_TOTAL_RISK_PCT') == '0.04'
            and os.getenv('MT5_PER_TRADE_RISK_PCT') == '0.01'
            and os.getenv('MT5_READONLY_ACCOUNT') == 'real')


def portfolio_available(symbol, symbols):
    roster = portfolio_roster()
    return (symbol in roster and symbol not in symbols and len(symbols) < 4
            and all(s in roster for s in symbols) and len(set(symbols)) == len(symbols))


def _floor_to_step(value: float, step: float) -> float:
    units = (Decimal(str(value)) / Decimal(str(step))).to_integral_value(rounding=ROUND_DOWN)
    return float(units * Decimal(str(step)))


def calculate_position_size(
    *,
    balance: float,
    per_trade_risk_pct: float,
    max_total_risk_pct: float,
    loss_per_lot: float,
    costs_per_lot: float,
    volume_min: float,
    volume_max: float,
    volume_step: float,
    existing_position_risks: list[float | None],
    portfolio: bool = False,
) -> dict[str, Any]:
    """Return an explainable sizing decision in account currency.

    A None existing risk means a position has no measurable stop-loss risk; fail closed.
    All monetary inputs must already be expressed in the account currency.
    """
    numbers = (balance, per_trade_risk_pct, max_total_risk_pct, loss_per_lot,
               costs_per_lot, volume_min, volume_max, volume_step)
    if any(type(v) not in (int, float) or not math.isfinite(v) for v in numbers):
        raise ValueError("All sizing inputs must be numeric")
    if balance <= 0 or not 0 < per_trade_risk_pct <= MAX_RISK:
        raise ValueError("Balance and per-trade risk percentage are invalid")
    if portfolio is True:
        if max_total_risk_pct != PORTFOLIO_CAP or len(existing_position_risks) >= 4:
            return {"approved": False, "reason": "Invalid portfolio cap or portfolio full."}
    elif not 0 < max_total_risk_pct <= MAX_RISK or per_trade_risk_pct > max_total_risk_pct:
        raise ValueError("Total risk must cover per-trade risk and cannot exceed 1%")
    if loss_per_lot <= 0 or costs_per_lot < 0:
        raise ValueError("Loss per lot must be positive and costs cannot be negative")
    if volume_min <= 0 or volume_max < volume_min or volume_step <= 0:
        raise ValueError("Broker volume specifications are invalid")
    if any(type(risk) not in (int, float) or not math.isfinite(risk) or risk < 0
           for risk in existing_position_risks):
        return {"approved": False, "reason": "An existing position has unknown or invalid stop-loss risk."}

    if existing_position_risks and portfolio is not True:
        return {"approved": False, "reason": "One-position limit: account already has an open position."}
    existing_risk = sum(existing_position_risks, 0.0)
    per_trade_cap = balance * per_trade_risk_pct
    total_cap = balance * max_total_risk_pct
    remaining_total = total_cap - existing_risk
    allowed_risk = min(per_trade_cap, remaining_total)
    if allowed_risk <= 0:
        return {
            "approved": False,
            "reason": "The portfolio total-risk limit has been reached.",
            "existing_risk": existing_risk,
            "total_risk_cap": total_cap,
        }

    risk_per_lot = loss_per_lot + costs_per_lot
    raw_volume = allowed_risk / risk_per_lot
    volume = _floor_to_step(min(raw_volume, volume_max), volume_step)
    if volume + 1e-12 < volume_min:
        return {
            "approved": False,
            "reason": "Broker minimum volume exceeds the available risk budget.",
            "max_volume_by_risk": raw_volume,
            "minimum_volume": volume_min,
            "allowed_risk": allowed_risk,
            "existing_risk": existing_risk,
        }

    estimated_risk = (float(Decimal(str(volume)) * Decimal(str(risk_per_lot)))
                      if portfolio is True else volume * risk_per_lot)
    return {
        "approved": (estimated_risk <= allowed_risk and existing_risk + estimated_risk <= total_cap
                     if portfolio is True else estimated_risk <= allowed_risk + 1e-8),
        "volume": volume,
        "estimated_risk": estimated_risk,
        "existing_risk": existing_risk,
        "combined_risk": existing_risk + estimated_risk,
        "allowed_risk": allowed_risk,
        "per_trade_cap": per_trade_cap,
        "total_risk_cap": total_cap,
        "risk_percent_of_balance": estimated_risk / balance * 100,
        "reason": "Sizing passed deterministic risk limits." if estimated_risk <= allowed_risk + 1e-8
                  else "Rounded volume exceeds the available risk budget.",
    }


# ---------------------------------------------------------------------------------------------
# Trade-proposal evaluation. Independent of the AI: the agents supply only symbol, side, entry
# and stop-loss. Every limit below is an operator setting read from the environment.
# ---------------------------------------------------------------------------------------------


class RiskConfigError(ValueError):
    pass


def _env_number(name: str, default: float | None) -> float | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise RiskConfigError(f"{name} must be a number") from exc
    if not math.isfinite(value) or value < 0:
        raise RiskConfigError(f"{name} must be a finite, non-negative number")
    return value


@dataclass(frozen=True)
class RiskConfig:
    per_trade_risk_pct: float = MAX_RISK
    max_total_risk_pct: float = MAX_RISK
    # Commission + fees per 1.0 lot round trip, in account currency. None = not configured -> HOLD.
    costs_per_lot: float | None = None
    slippage_points: float = 10.0
    max_spread_points: float = 30.0
    max_tick_age_seconds: float = 30.0
    max_entry_deviation_points: float = 30.0
    # The setting that supplies costs_per_lot, named in the HOLD reason when it is missing.
    costs_setting: str = "MT5_ESTIMATED_COSTS_PER_LOT"
    # Operator attestation: the configured round-trip amount is in this exact unit.
    costs_currency: str = ""

    def fee_issue(self, currency: Any) -> str | None:
        if self.costs_per_lot is None:
            return f"{self.costs_setting} is not set; commission/fees per lot are unknown"
        if not isinstance(currency, str) or not currency.strip():
            return "ACCOUNT_CURRENCY_UNKNOWN"
        if not self.costs_currency:
            return "MT5_COSTS_CURRENCY unconfirmed"
        if self.costs_currency != currency.strip().upper():
            return "MT5_COSTS_CURRENCY mismatch"
        return None

    @classmethod
    def from_env(cls) -> "RiskConfig":
        d = cls()
        return cls(
            per_trade_risk_pct=_env_number("MT5_PER_TRADE_RISK_PCT", d.per_trade_risk_pct),
            max_total_risk_pct=_env_number("MT5_MAX_TOTAL_RISK_PCT", d.max_total_risk_pct),
            costs_per_lot=_env_number("MT5_ESTIMATED_COSTS_PER_LOT", None),
            costs_currency=os.environ.get("MT5_COSTS_CURRENCY", "").strip().upper(),
            slippage_points=_env_number("MT5_SLIPPAGE_POINTS", d.slippage_points),
            max_spread_points=_env_number("MT5_MAX_SPREAD_POINTS", d.max_spread_points),
            max_tick_age_seconds=_env_number("MT5_MAX_TICK_AGE_SECONDS", d.max_tick_age_seconds),
            max_entry_deviation_points=_env_number(
                "MT5_MAX_ENTRY_DEVIATION_POINTS", d.max_entry_deviation_points),
        )

    @classmethod
    def for_symbol(cls, symbol: str, point: float | None) -> "RiskConfig":
        """Limits for one symbol: global settings, then asset-class defaults, then per-symbol settings.

        The global point limits are sized for FX quotes. Gold and bitcoin use defaults expressed in
        price (USD) and converted with the broker's live point, so they hold across 2- or 3-digit
        quotes. MT5_<SETTING>_<SYMBOL> (e.g. MT5_MAX_SPREAD_POINTS_BTCUSD) overrides either. Gold and
        bitcoin costs differ from FX costs, so they need MT5_ESTIMATED_COSTS_PER_LOT_<SYMBOL>.
        """
        config = cls.from_env()
        if scanner_portfolio() and symbol not in PORTFOLIO_SYMBOLS:
            # Never inherit a global or primary-symbol fee for a scanner candidate.
            config = replace(config, costs_per_lot=None, costs_setting='MT5_ESTIMATED_COSTS_PER_LOT_' + env_suffix(symbol))
        klass = asset_class(symbol)
        changes: dict[str, Any] = {}
        defaults = CLASS_PRICE_LIMITS.get(klass)
        if defaults and isinstance(point, (int, float)) and point > 0:
            changes.update({field: float(round(price / point)) for field, price in defaults.items()})
            # Opt-in for the 8795 cent symbol only. Never round the USD ceiling upward.
            if symbol == 'BTCUSDc' and os.environ.get('MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC') == '250':
                changes['max_entry_deviation_points'] = float(math.floor(250.0 / point))
        suffix = env_suffix(symbol)
        for field, setting in _SYMBOL_SETTINGS:
            value = _env_number(f"{setting}_{suffix}", None)
            if value is not None:
                changes[field] = value
        if klass != "fx" or "costs_per_lot" in changes:
            changes.setdefault("costs_per_lot", None)
            changes["costs_setting"] = f"MT5_ESTIMATED_COSTS_PER_LOT_{suffix}"
        return replace(config, **changes)


# Default limits in price units (USD per unit) for non-FX classes, converted to points per symbol.
CLASS_PRICE_LIMITS: dict[str, dict[str, float]] = {
    # Gold: spread 0.50, slippage 0.30, entry within 1.00 of the executable price.
    "metal": {"max_spread_points": 0.50, "slippage_points": 0.30, "max_entry_deviation_points": 1.00},
    # Bitcoin: spread 50, slippage 30, entry within 100 of the executable price.
    "crypto": {"max_spread_points": 50.0, "slippage_points": 30.0, "max_entry_deviation_points": 100.0},
}

_SYMBOL_SETTINGS = (
    ("costs_per_lot", "MT5_ESTIMATED_COSTS_PER_LOT"),
    ("slippage_points", "MT5_SLIPPAGE_POINTS"),
    ("max_spread_points", "MT5_MAX_SPREAD_POINTS"),
    ("max_tick_age_seconds", "MT5_MAX_TICK_AGE_SECONDS"),
    ("max_entry_deviation_points", "MT5_MAX_ENTRY_DEVIATION_POINTS"),
)


def evaluate_trade_proposal(
    *,
    side: str,
    entry_price: float,
    stop_loss_price: float,
    specs: dict[str, Any],
    tick: dict[str, Any],
    account: dict[str, Any],
    existing_position_risks: list[float | None],
    config: RiskConfig,
    profit_for: Callable[[float, float], float | None],
    margin_for: Callable[[float], float | None],
    clock: Callable[[], float],
) -> dict[str, Any]:
    """Return RISK_APPROVED with a volume, or HOLD with every failed check listed.

    profit_for(volume, exit_price) -> hypothetical P/L in account currency (MT5 order_calc_profit).
    margin_for(volume) -> required margin in account currency (MT5 order_calc_margin).
    Fail closed: any missing fact, failed calculation or limit breach yields HOLD.
    """
    checks: list[dict[str, Any]] = []

    def check(name: str, passed: bool, detail: str) -> bool:
        checks.append({"check": name, "passed": bool(passed), "detail": detail})
        return bool(passed)

    def hold(extra: dict[str, Any] | None = None) -> dict[str, Any]:
        return {
            "decision": "HOLD", "approved": False, "volume": None,
            "reasons": [c["detail"] for c in checks if not c["passed"]],
            "checks": checks, "config": asdict(config), **(extra or {}),
        }

    if side not in {"buy", "sell"}:
        check("side", False, "side must be buy or sell")
        return hold()
    if not all(isinstance(v, (int, float)) and math.isfinite(v) and v > 0
               for v in (entry_price, stop_loss_price)):
        check("prices", False, "entry and stop-loss must be positive finite prices")
        return hold()
    protective = stop_loss_price < entry_price if side == "buy" else stop_loss_price > entry_price
    if not check("stop_side", protective, "stop-loss is on the protective side of entry" if protective
                 else "stop-loss is on the wrong side of entry"):
        return hold()

    ok = check("symbol_specs", bool(specs.get("eligible_for_trade_analysis")),
               "broker specifications complete" if specs.get("eligible_for_trade_analysis")
               else "symbol specs incomplete: " + "; ".join(specs.get("eligibility_problems", [])))
    currency = account.get("currency")
    ok &= check("account_currency", bool(currency), f"account currency {currency}" if currency
                else "account currency unknown")
    fee_issue = config.fee_issue(currency)
    if fee_issue:
        ok &= check("costs_configured", False, fee_issue)
    else:
        check("costs_configured", True, f"costs allowance {config.costs_per_lot} {currency} per lot")
    if not ok:
        return hold()

    point = float(specs["point"])
    def tick_current() -> bool:
        age = tick.get("age_seconds")
        try:
            observed = timestamp(tick.get("time_utc"))
            as_of = timestamp(tick.get("as_of_utc"))
            limit = min(config.max_tick_age_seconds, 30)
            return (tick.get("fresh") is True and not tick.get("problems")
                    and type(age) in (float, int) and 0 <= age <= limit
                    and observed <= as_of <= (now := clock()) and 0 <= now - observed <= limit)
        except (ValueError, TypeError, OverflowError):
            return False

    fresh = tick_current()
    ok &= check("tick_fresh", fresh, f"tick age {tick.get('age_seconds')}s" if fresh
                else "tick stale or invalid: " + "; ".join(tick.get("problems") or
                                                           [f"age {tick.get('age_seconds')}s"]))
    spread_points = tick.get("spread_points")
    ok &= check("spread", spread_points is not None and spread_points <= config.max_spread_points,
                f"spread {spread_points} points (limit {config.max_spread_points:g})")
    market = float(tick["ask"] if side == "buy" else tick["bid"]) if fresh else None
    if market is not None:
        deviation = abs(entry_price - market) / point
        ok &= check("entry_near_market", deviation <= config.max_entry_deviation_points,
                    f"entry {deviation:.1f} points from executable price {market} "
                    f"(limit {config.max_entry_deviation_points:g})")
    stop_points = abs(entry_price - stop_loss_price) / point
    stops_level = int(specs.get("trade_stops_level") or 0)
    ok &= check("stops_level", stop_points >= stops_level,
                f"stop distance {stop_points:.1f} points (broker minimum {stops_level})")
    if not ok:
        return hold({"stop_distance_points": stop_points})

    # Stress the stop by slippage and current spread so rounding can never exceed the budget.
    buffer_points = config.slippage_points + float(spread_points)
    stressed_stop = (stop_loss_price - buffer_points * point if side == "buy"
                     else stop_loss_price + buffer_points * point)
    vmin, vmax, vstep = float(specs["volume_min"]), float(specs["volume_max"]), float(specs["volume_step"])
    probe = max(vmin, min(1.0, vmax))
    pl = profit_for(probe, stressed_stop)
    if not check("loss_calculation", pl is not None and math.isfinite(pl) and pl < 0,
                 f"MT5 order_calc_profit: {pl} {currency} for {probe} lot to stressed stop {stressed_stop:.6f}"
                 if pl is not None else "MT5 order_calc_profit returned no value"):
        return hold()
    loss_per_lot = abs(float(pl)) / probe

    known = all(type(r) in (float, int) and math.isfinite(r) and r >= 0 for r in existing_position_risks)
    if not check("existing_positions_risk", known,
                 f"{len(existing_position_risks)} open position(s) with known stop-loss risk" if known
                 else "an open position has no stop-loss or its risk cannot be calculated"):
        return hold({"loss_per_lot": loss_per_lot})

    balance = float(account.get("balance") or 0)
    equity = float(account.get("equity") or 0)
    capital = min(balance, equity)
    if not check("risk_capital", math.isfinite(balance) and math.isfinite(equity) and capital > 0, f"risk capital min(balance, equity) = {capital} {currency}"):
        return hold()
    try:
        sizing = calculate_position_size(
            balance=capital, per_trade_risk_pct=config.per_trade_risk_pct,
            max_total_risk_pct=config.max_total_risk_pct, loss_per_lot=loss_per_lot,
            costs_per_lot=float(config.costs_per_lot), volume_min=vmin, volume_max=vmax,
            volume_step=vstep, existing_position_risks=existing_position_risks, portfolio=portfolio_mode(),
        )
    except ValueError as exc:
        check("sizing", False, f"sizing rejected inputs: {exc}")
        return hold()
    if not check("sizing", bool(sizing.get("approved")), sizing.get("reason", "")):
        return hold({"sizing": sizing, "loss_per_lot": loss_per_lot})

    volume = float(sizing["volume"])
    margin = margin_for(volume)
    free = float(account.get("margin_free") or 0)
    if not check("margin", margin is not None and math.isfinite(free) and 0 <= margin <= free,
                 f"required margin {margin} {currency}, free margin {free} {currency}"
                 if margin is not None else "MT5 order_calc_margin returned no value"):
        return hold({"sizing": sizing, "loss_per_lot": loss_per_lot})

    if not tick_current():
        check("tick_fresh", False, "tick expired or clock changed during sizing")
        return hold()

    return {
        "decision": "RISK_APPROVED", "approved": True, "volume": volume,
        "reasons": [], "checks": checks, "sizing": sizing,
        "loss_per_lot": loss_per_lot, "stressed_stop_price": stressed_stop,
        "stop_distance_points": stop_points, "buffer_points": buffer_points,
        "required_margin": margin, "config": asdict(config),
        "note": "Calculation only. The user decides whether to trade; nothing is sent to the broker.",
    }
