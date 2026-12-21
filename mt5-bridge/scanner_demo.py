"""Synthetic, reproducible multi-symbol history. These are not broker quotes."""
from random import Random

from market_analysis.quality import FIELDS, PERIODS, utc, timestamp
from market_analysis.scanner import UNIVERSE

END = int(timestamp('2026-12-16T12:00:00Z'))


def _market(index, symbol, cutoff):
    point = 0.001 if symbol.endswith('JPY') else 0.00001 if index < 28 else 0.01
    digits = 3 if point == 0.001 else 5 if point == 0.00001 else 2
    # The first two FX series are deliberately correlated. Aggregate all frames
    # from the same M15 history, with stable prices across successive observations.
    rng = Random(0 if index == 1 else index)
    sign = -1 if index % 3 == 2 else 1
    start = END - 34 * PERIODS['H4']
    price = 100000 + 500 * index
    candles = []
    for t in range(start, cutoff - 899, 900):
        step = sign * rng.randint(8, 24)
        if index in (7, 17):
            step = 0
        elif index % 6 == 4:
            step *= rng.choice((-1, 1))
        close = price + step
        candles.append((t, price, max(price, close) + 3, min(price, close) - 3, close))
        price = close

    def px(ticks):
        return round(ticks * point, digits)

    frames = {}
    for tf, period in PERIODS.items():
        size = period // 900
        end = len(candles) // size * size
        rows = []
        for i in range(end - 32 * size, end, size):
            group = candles[i:i + size]
            rows.append([utc(group[0][0]), px(group[0][1]), px(max(b[2] for b in group)),
                         px(min(b[3] for b in group)), px(group[-1][4]), size * 100])
        frames[tf] = {'columns': list(FIELDS), 'rows': rows, 'quality': {'valid': True, 'stale': False}}
    name = symbol + 'c'
    spread = 12 if index == 9 else 1
    snapshot = {
        'symbol': name, 'source': 'SIMULATED', 'as_of_utc': utc(cutoff),
        'analysis_allowed': True, 'hold_reasons': [], 'limits_points': {'max_spread': 5},
        'specs': {'name': name, 'eligible_for_trade_analysis': True, 'point': point,
                  'trade_tick_size': point, 'volume_min': 0.1 if index == 11 else 0.01},
        'tick': {'time_utc': utc(cutoff - (90 if index == 6 else 0)), 'fresh': True,
                 'bid': px(price), 'ask': px(price + spread), 'spread_points': spread},
        'timeframes': frames,
    }
    return {'snapshot': snapshot, 'session_open': index != 3, 'max_volume': 0.05,
            'fee_points': 15 if index == 13 else 0.5}


def demo(offset=0):
    cutoff = END + offset
    return {'cutoff_utc': utc(cutoff), 'suffix': 'c',
            'markets': [_market(i, root, cutoff) for i, root in enumerate(UNIVERSE)]}


def demo_stream():
    for offset in range(-60, 61, 10):
        yield demo(offset)
