"""Offline in-sample / out-of-sample stability validation of M15 descriptions.

Reports direction, value-area and regime stability only. No trade, P&L or order fields.
No terminal, network or system clock is used.
"""
import re

from .quality import Bar, InvalidData, timestamp
from .regime import MIN_BARS
from .replay import replay

MIN_OOS_CHECKPOINTS = 8
SYMBOL_PATTERN = re.compile(r'^[A-Za-z0-9._-]{1,32}$')
SESSIONS = (('ASIA', 0, 8), ('LONDON', 8, 13), ('NEW_YORK', 13, 21))
OFF_HOURS = 'OFF_HOURS'


def _session(as_of_seconds: float) -> str:
    hour = (int(as_of_seconds) % 86400) // 3600
    for name, start, end in SESSIONS:
        if start <= hour < end:
            return name
    return OFF_HOURS


def _summary(report: dict) -> dict:
    return {
        'candidates': report['candidates'],
        'evaluated': report['evaluated'],
        'skipped_gaps': report['skipped_gaps'],
        'direction': report['direction'],
        'close_in_value_area': report['close_in_value_area'],
        'regime_stability': report['regime_stability'],
    }


def _sessions(checkpoints: list) -> dict:
    buckets = {name: [] for name, _, _ in SESSIONS}
    buckets[OFF_HOURS] = []
    for point in checkpoints:
        buckets[_session(timestamp(point['observation']['as_of_utc']))].append(point)
    result = {}
    for name, points in buckets.items():
        hits = sum(1 for p in points if p['outcome']['direction_hit'])
        scored = sum(1 for p in points if p['outcome']['direction_hit'] is not None)
        zones = [p['outcome']['close_in_value_area'] for p in points
                 if p['outcome']['close_in_value_area'] is not None]
        inside = sum(1 for z in zones if z)
        result[name] = {
            'checkpoints': len(points),
            'direction': {'hits': hits, 'scored': scored,
                          'rate': hits / scored if scored else None},
            'close_in_value_area': {'hits': inside, 'scored': len(zones),
                                    'rate': inside / len(zones) if zones else None},
        }
    return result


def _check_params(datasets, tick_size_by_symbol, train_ratio, history_bars, horizon_bars, step_bars):
    if not isinstance(datasets, dict) or not datasets or len(datasets) > 32:
        raise InvalidData('INVALID_SYMBOLS')
    if not isinstance(tick_size_by_symbol, dict) or set(tick_size_by_symbol) != set(datasets):
        raise InvalidData('SYMBOL_MISMATCH')
    for symbol in datasets:
        if not isinstance(symbol, str) or not SYMBOL_PATTERN.match(symbol):
            raise InvalidData('INVALID_SYMBOLS')
        if not isinstance(datasets[symbol], (tuple, list)):
            raise InvalidData('INVALID_BARS')
    if type(train_ratio) is not float or not 0.0 < train_ratio < 1.0:
        raise InvalidData('INVALID_SPLIT_RATIO')
    if (type(history_bars) is not int or not MIN_BARS <= history_bars <= 2000
            or type(horizon_bars) is not int or horizon_bars < 1
            or type(step_bars) is not int or step_bars < 1):
        raise InvalidData('INVALID_REPLAY_PARAMETERS')


def validate_series(datasets: dict[str, tuple[Bar, ...]], *, tick_size_by_symbol: dict[str, float],
                    train_ratio=0.7, history_bars=64, horizon_bars=4, step_bars=4) -> dict:
    """Replay each symbol on a time-ordered train prefix and a later out-of-sample suffix.

    The out-of-sample replay sees only out-of-sample bars, so no training bar is reused there
    and no bar after a checkpoint influences that checkpoint's observation.
    """
    _check_params(datasets, tick_size_by_symbol, train_ratio, history_bars, horizon_bars, step_bars)
    needed = history_bars + horizon_bars + step_bars * (MIN_OOS_CHECKPOINTS - 1)
    symbols = {}
    for symbol in sorted(datasets):
        rows = tuple(datasets[symbol])
        split = int(len(rows) * train_ratio)
        train, oos = rows[:split], rows[split:]
        if len(oos) < needed:
            raise InvalidData('INSUFFICIENT_OOS')
        if len(train) < history_bars + horizon_bars:
            raise InvalidData('INSUFFICIENT_HISTORY')
        # Each replay checks ordering internally, but neither sees the split boundary.
        if any(not isinstance(b, Bar) or type(b.time) is not int for b in (train[-1], oos[0])):
            raise InvalidData('INVALID_M15_TIME')
        if oos[0].time <= train[-1].time:
            raise InvalidData('UNORDERED_OR_OVERLAPPING')
        in_sample = replay(train, tick_size=tick_size_by_symbol[symbol], history_bars=history_bars,
                           horizon_bars=horizon_bars, step_bars=step_bars,
                           include_checkpoints=False)
        out = replay(oos, tick_size=tick_size_by_symbol[symbol], history_bars=history_bars,
                     horizon_bars=horizon_bars, step_bars=step_bars, include_checkpoints=True)
        if out['evaluated'] < MIN_OOS_CHECKPOINTS:
            raise InvalidData('INSUFFICIENT_OOS')
        checkpoints = out.pop('checkpoints')
        oos_summary = _summary(out)
        oos_summary['sessions'] = _sessions(checkpoints)
        symbols[symbol] = {
            'tick_size': tick_size_by_symbol[symbol],
            'train_bars': len(train),
            'oos_bars': len(oos),
            'in_sample': _summary(in_sample),
            'out_of_sample': oos_summary,
        }
    return {
        'schema_version': 1,
        'timeframe': 'M15',
        'train_ratio': train_ratio,
        'parameters': {'history_bars': history_bars, 'horizon_bars': horizon_bars,
                       'step_bars': step_bars, 'min_oos_checkpoints': MIN_OOS_CHECKPOINTS},
        'symbols': symbols,
    }
