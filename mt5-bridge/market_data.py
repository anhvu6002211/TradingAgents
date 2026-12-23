"""Pure candle/tick normalisation and data-quality checks. No MT5 import; fully unit-testable.

Rules:
- Only candles whose period has fully elapsed (open_utc + timeframe <= now) are returned.
- Duplicate, out-of-order, misaligned or non-finite/inconsistent OHLC rows are errors.
- Missing bars are counted; only markets with a weekly close can exempt weekend gaps.
- A series whose newest closed candle is older than one period (+ grace) is stale.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Iterable

TIMEFRAME_SECONDS = {"H4": 4 * 3600, "H1": 3600, "M15": 15 * 60}
FUTURE_TICK_PROBLEM = "tick timestamp is in the future; server time offset is wrong"
STALE_GRACE_SECONDS = 180
MAX_INTRAWEEK_MISSING_RATIO = 0.02


def iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _field(row: Any, name: str) -> Any:
    try:
        return row[name]
    except (KeyError, IndexError, TypeError, ValueError):
        return getattr(row, name)


def _num(value: Any) -> float:
    value = value.item() if hasattr(value, "item") else value
    if type(value) not in (int, float):
        raise ValueError("expected a numeric rate field")
    return float(value)


def _count(value: Any) -> int:
    n = _num(value)
    if not n.is_integer() or not 0 <= n <= 2**53 - 1:
        raise ValueError("expected a non-negative safe integer")
    return int(n)


def _spans_weekend(start_server_ts: int, end_server_ts: int) -> bool:
    """True when a gap in broker server time touches Saturday or Sunday (FX weekly close)."""
    day = 86400
    t = start_server_ts
    while t <= end_server_ts:
        if datetime.fromtimestamp(t, tz=timezone.utc).weekday() >= 5:
            return True
        t += day
    return datetime.fromtimestamp(end_server_ts, tz=timezone.utc).weekday() >= 5


def build_candles(
    rows: Iterable[Any] | None,
    *,
    timeframe: str,
    offset_seconds: int,
    now_utc: float,
    max_session_break_seconds: int = 0,
    allow_weekend_gap: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Normalise MT5 rates rows into closed UTC candles plus a quality report.

    max_session_break_seconds: a mid-week gap with at most this much missing time is a scheduled
    daily break (gold's ~1 h close, a crypto maintenance window) and is counted, not treated as
    missing data. FX symbols use 0.
    """
    if timeframe not in TIMEFRAME_SECONDS:
        raise ValueError("timeframe must be H4, H1 or M15")
    tf = TIMEFRAME_SECONDS[timeframe]
    errors: list[str] = []
    warnings: list[str] = []
    candles: list[dict[str, Any]] = []
    dropped_forming = 0
    duplicates = 0
    out_of_order = 0
    misaligned = 0
    bad_ohlc = 0
    bad_volume = 0
    bad_time = 0
    missing_intraweek = 0
    weekend_gaps = 0
    session_breaks = 0
    gap_details: list[dict[str, Any]] = []
    previous_server_ts: int | None = None
    seen: set[int] = set()

    for row in list(rows) if rows is not None else []:
        try:
            server_ts = _count(_field(row, "time"))
        except (TypeError, ValueError, AttributeError, OverflowError):
            bad_time += 1
            continue
        try:
            o, h, l, c = (_num(_field(row, k)) for k in ("open", "high", "low", "close"))
        except (TypeError, ValueError, AttributeError, OverflowError):
            bad_ohlc += 1
            continue
        try:
            tick_volume = _count(_field(row, "tick_volume"))
        except (TypeError, ValueError, AttributeError, OverflowError):
            bad_volume += 1
            continue
        try:
            spread = _count(_field(row, "spread"))
        except (TypeError, ValueError, AttributeError, OverflowError):
            spread = None  # optional historical field, never substitute a zero spread
        utc_ts = server_ts - offset_seconds
        if server_ts <= 0 or utc_ts > now_utc + 60:
            errors.append(f"invalid timestamp {server_ts}")
            continue
        if utc_ts + tf > now_utc:
            dropped_forming += 1  # still forming: never used as confirmation
            continue
        if server_ts in seen:
            duplicates += 1
            continue
        if previous_server_ts is not None and server_ts < previous_server_ts:
            out_of_order += 1
            continue
        if server_ts % min(tf, 3600) != 0:
            misaligned += 1
        if not all(math.isfinite(v) and v > 0 for v in (o, h, l, c)) or h < max(o, c) or l > min(o, c) or h < l:
            bad_ohlc += 1
            continue
        if previous_server_ts is not None:
            gap = server_ts - previous_server_ts
            if gap > tf:
                missing = gap // tf - 1
                detail = {
                    "from_utc": iso_utc(previous_server_ts - offset_seconds),
                    "to_utc": iso_utc(server_ts - offset_seconds),
                    "missing": missing,
                }
                if allow_weekend_gap and _spans_weekend(previous_server_ts, server_ts):
                    weekend_gaps += 1
                    detail["kind"] = "WEEKEND_GAP"
                elif gap - tf <= max_session_break_seconds:
                    session_breaks += 1
                    detail["kind"] = "SESSION_BREAK"
                else:
                    missing_intraweek += missing
                    detail["kind"] = "MISSING_BARS"
                gap_details.append(detail)
        seen.add(server_ts)
        previous_server_ts = server_ts
        candles.append({
            "time_utc": iso_utc(utc_ts),
            "open": o, "high": h, "low": l, "close": c,
            "tick_volume": tick_volume,
            "spread_points": spread,
            "closed": True,
        })

    if duplicates:
        errors.append(f"{duplicates} duplicate candle timestamp(s)")
    if out_of_order:
        errors.append(f"{out_of_order} out-of-order candle(s)")
    if misaligned:
        errors.append(f"{misaligned} candle(s) not aligned to the {timeframe} grid")
    if bad_time:
        errors.append(f"{bad_time} candle(s) with invalid timestamp")
    if bad_volume:
        errors.append(f"{bad_volume} candle(s) with invalid tick volume")
    if bad_ohlc:
        errors.append(f"{bad_ohlc} candle(s) with invalid OHLC values")
    if not candles:
        errors.append("no closed candles returned")
    if missing_intraweek:
        ratio = missing_intraweek / max(1, len(candles) + missing_intraweek)
        text = f"{missing_intraweek} missing {timeframe} bar(s) inside the trading week ({ratio:.1%})"
        (errors if ratio > MAX_INTRAWEEK_MISSING_RATIO else warnings).append(text)

    stale = True
    age = None
    last_close_utc = None
    if candles:
        last_open = datetime.fromisoformat(candles[-1]["time_utc"].replace("Z", "+00:00")).timestamp()
        last_close_utc = last_open + tf
        age = now_utc - last_close_utc
        stale = age > tf + STALE_GRACE_SECONDS
        if stale:
            warnings.append(
                f"newest closed {timeframe} candle ended {age / 60:.0f} min ago (market closed or feed stalled)"
            )

    quality = {
        "valid": not errors,
        "stale": stale,
        "errors": errors,
        "warnings": warnings,
        "closed_count": len(candles),
        "dropped_forming": dropped_forming,
        "duplicates": duplicates,
        "missing_bars_intraweek": missing_intraweek,
        "weekend_gaps": weekend_gaps,
        "session_breaks": session_breaks,
        "gap_details": gap_details[:32],
        "last_closed_open_utc": candles[-1]["time_utc"] if candles else None,
        "last_closed_close_utc": iso_utc(last_close_utc) if last_close_utc else None,
        "age_seconds_since_last_close": round(age, 1) if age is not None else None,
    }
    return candles, quality


def quote_fields(tick: Any, point: float) -> dict[str, Any]:
    """Validate numeric fields even when the broker clock cannot be resolved."""
    bid, ask = _num(tick.bid), _num(tick.ask)
    if not math.isfinite(bid) or not math.isfinite(ask):
        raise ValueError("invalid bid/ask")
    if not math.isfinite(point) or point <= 0:
        raise ValueError("invalid symbol point")
    points = (ask - bid) / point
    if not math.isfinite(points):
        raise ValueError("invalid spread")
    return {"bid": bid, "ask": ask, "spread_points": round(points)}


def build_tick(tick: Any, *, point: float, offset_seconds: int, now_utc: float, max_age_s: float) -> dict[str, Any]:
    """Normalise a symbol_info_tick() result and judge freshness."""
    quote = quote_fields(tick, point)
    bid, ask = quote["bid"], quote["ask"]
    # MT5 time_msc includes the fraction that integer time discards.
    millis = getattr(tick, "time_msc", None)
    utc_ts = (millis / 1000 if millis is not None else tick.time) - offset_seconds
    age = now_utc - utc_ts
    max_age_s = min(max_age_s, 30)
    problems = []
    if millis is not None and millis // 1000 != int(tick.time):
        problems.append("inconsistent tick timestamps")
    if not math.isfinite(age) or not math.isfinite(max_age_s):
        problems.append("invalid tick time")
    if bid <= 0 or ask <= 0 or ask < bid:
        problems.append("invalid bid/ask")
    if age > max_age_s:
        problems.append(f"tick is {age:.0f}s old (limit {max_age_s:.0f}s)")
    if age < 0:
        problems.append(FUTURE_TICK_PROBLEM)
    return {
        **quote, "last": float(getattr(tick, "last", 0.0) or 0.0),
        "spread_price": ask - bid,
        "time_utc": iso_utc(utc_ts),
        "age_seconds": age,
        "fresh": not problems,
        "problems": problems,
    }
