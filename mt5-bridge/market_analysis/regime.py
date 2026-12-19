"""Descriptive, causal OHLC features. Thresholds are heuristics, not probabilities."""
from math import fsum

from .quality import Bar, PERIODS, utc

MIN_BARS = 32


def describe(bars: tuple[Bar, ...], timeframe: str) -> dict:
    last = bars[-1]
    result = {
        'as_of_utc': utc(last.time + PERIODS[timeframe]), 'bars': len(bars),
        'regime': 'UNCLEAR', 'structure': None, 'breakout': None,
        'relative_tick_volume': None, 'efficiency_20': None, 'range_ratio': None,
    }
    if len(bars) < MIN_BARS:
        return {**result, 'reason': 'SHORT_HISTORY'}

    # Compare successive ten-bar zones, not future-confirmed pivot points.
    older, recent = bars[-20:-10], bars[-10:]
    high_change = max(b.high for b in recent) - max(b.high for b in older)
    low_change = min(b.low for b in recent) - min(b.low for b in older)
    structure = ('HH_HL' if high_change > 0 and low_change > 0 else
                 'LH_LL' if high_change < 0 and low_change < 0 else 'MIXED')
    previous = bars[-21:-1]
    breakout = ('ABOVE' if last.close > max(b.high for b in previous) else
                'BELOW' if last.close < min(b.low for b in previous) else 'NONE')
    mean_ticks = fsum(b.ticks for b in previous) / 20
    travel = fsum(abs(b.close - a.close) for a, b in zip(previous, bars[-20:]))
    change = last.close - previous[0].close
    efficiency = abs(change) / travel if travel else 0.0
    ranges = [max(b.high, a.close) - min(b.low, a.close)
              for a, b in zip(bars[-32:-1], bars[-31:])]
    baseline = fsum(ranges[:-3]) / 28
    ratio = (fsum(ranges[-3:]) / 3) / baseline if baseline else None
    result.update(structure=structure, breakout=breakout, efficiency_20=round(efficiency, 4),
                  range_ratio=round(ratio, 4) if ratio is not None else None,
                  relative_tick_volume=round(last.ticks / mean_ticks, 4) if mean_ticks else None)
    if not baseline or not any(ranges[-3:]):
        result['reason'] = 'INSUFFICIENT_PRICE_MOVEMENT'
    elif ratio >= 2.0:
        result['regime'] = 'VOLATILE'
    elif efficiency >= 0.55 and change > 0 and structure == 'HH_HL':
        result['regime'] = 'TRENDING_UP'
    elif efficiency >= 0.55 and change < 0 and structure == 'LH_LL':
        result['regime'] = 'TRENDING_DOWN'
    elif efficiency <= 0.30 and breakout == 'NONE':
        result['regime'] = 'RANGING'
    else:
        result['reason'] = 'MIXED_EVIDENCE'
    return result


def alignment(frames: dict) -> str:
    states = {frame['regime'] for frame in frames.values()}
    if 'UNCLEAR' in states:
        return 'UNCLEAR'
    return states.pop() if len(states) == 1 else 'MIXED'
