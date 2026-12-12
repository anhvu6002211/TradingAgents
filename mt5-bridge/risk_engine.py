"""Deterministic position sizing. No broker order functions are used."""
from __future__ import annotations

from decimal import Decimal, ROUND_DOWN
from typing import Any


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
) -> dict[str, Any]:
    """Return an explainable sizing decision in account currency.

    A None existing risk means a position has no measurable stop-loss risk; fail closed.
    All monetary inputs must already be expressed in the account currency.
    """
    numbers = (balance, per_trade_risk_pct, max_total_risk_pct, loss_per_lot,
               costs_per_lot, volume_min, volume_max, volume_step)
    if any(not isinstance(v, (int, float)) for v in numbers):
        raise ValueError("All sizing inputs must be numeric")
    if balance <= 0 or not 0 < per_trade_risk_pct <= 1:
        raise ValueError("Balance and per-trade risk percentage are invalid")
    if not 0 < max_total_risk_pct <= 1 or per_trade_risk_pct > max_total_risk_pct:
        raise ValueError("Total risk percentage must be >= per-trade risk percentage")
    if loss_per_lot <= 0 or costs_per_lot < 0:
        raise ValueError("Loss per lot must be positive and costs cannot be negative")
    if volume_min <= 0 or volume_max < volume_min or volume_step <= 0:
        raise ValueError("Broker volume specifications are invalid")
    if any(risk is None or not isinstance(risk, (int, float)) or risk < 0
           for risk in existing_position_risks):
        return {"approved": False, "reason": "An existing position has unknown or invalid stop-loss risk."}

    existing_risk = sum(float(risk) for risk in existing_position_risks)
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
    volume = min(volume_max, _floor_to_step(raw_volume, volume_step))
    if volume + 1e-12 < volume_min:
        return {
            "approved": False,
            "reason": "Broker minimum volume exceeds the available risk budget.",
            "max_volume_by_risk": raw_volume,
            "minimum_volume": volume_min,
            "allowed_risk": allowed_risk,
            "existing_risk": existing_risk,
        }

    estimated_risk = volume * risk_per_lot
    return {
        "approved": estimated_risk <= allowed_risk + 1e-8,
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
