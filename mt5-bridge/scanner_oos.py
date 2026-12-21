"""Offline, fixed-rule comparison of the same scanner on two symbol universes."""
import argparse
from bisect import bisect_right
from collections import Counter
import csv
from decimal import Decimal
import json
from pathlib import Path
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis.quality import FIELDS, InvalidData, PERIODS, number, timestamp, utc
from market_analysis.regime import MIN_BARS
from market_analysis.scanner import UNIVERSE, scan

LEGACY = ('EURUSD', 'GBPUSD', 'XAUUSD', 'BTCUSD', 'ETHUSD')
STEP = PERIODS['M15']
HORIZON = 4 * STEP


def _rows(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        if path.suffix.lower() == '.jsonl':
            for line in stream:
                if line.strip():
                    yield json.loads(line)
        elif path.suffix.lower() == '.csv':
            reader = csv.DictReader(stream, strict=True)
            if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
                raise InvalidData('INVALID_CSV_HEADER')
            yield from reader
        else:
            raise InvalidData('EXPECTED_CSV_OR_JSONL')


def _numeric(value):
    return number(float(value) if isinstance(value, str) else value)


def load_history(rows, config):
    suffix = config['suffix']
    specs = config['symbols']
    base = {root + suffix for root in LEGACY}
    if not base < set(specs) <= {root + suffix for root in UNIVERSE}:
        raise InvalidData('REQUIRE_LEGACY_FIVE_PLUS_EXTRA')
    for spec in specs.values():
        for key in ('point', 'trade_tick_size', 'volume_min', 'max_volume'):
            number(spec[key], positive=True)
        for key in ('fee_points', 'max_spread'):
            number(spec[key])
        for tf, intervals in spec.get('closed_intervals', {}).items():
            if tf not in ('H1', 'H4') or not isinstance(intervals, list):
                raise InvalidData('INVALID_CALENDAR')
            for start, end in intervals:
                delta = timestamp(end) - timestamp(start)
                if not 0 < delta <= 72 * 3600 or delta % PERIODS[tf]:
                    raise InvalidData('INVALID_CALENDAR')
    history = {s: {tf: {} for tf in PERIODS} for s in sorted(specs)}
    for row in rows:
        s, tf = row['symbol'], row['timeframe']
        if s not in history or tf not in PERIODS:
            raise InvalidData('UNEXPECTED_SERIES')
        start = timestamp(row['time_utc'])
        if start <= 0 or start % min(3600, PERIODS[tf]):
            raise InvalidData('MISALIGNED_BAR')
        end = int(start) + PERIODS[tf]
        bars = history[s][tf]
        if end in bars:
            raise InvalidData('DUPLICATE_BAR')
        o, h, low, c = (_numeric(row[k]) for k in FIELDS[1:5])
        volume = _numeric(row['tick_volume'])
        if not (0 < low <= min(o, c) <= max(o, c) <= h and int(volume) == volume <= 2**53 - 1):
            raise InvalidData('INVALID_BAR')
        spread = _numeric(row['spread_points']) if tf == 'M15' else None
        bars[end] = ([utc(start), o, h, low, c, int(volume)], spread)
    for frames in history.values():
        for tf, bars in frames.items():
            if len(bars) < MIN_BARS:
                raise InvalidData('SHORT_HISTORY')
            times = sorted(bars)
            if any(b - a < PERIODS[tf] for a, b in zip(times, times[1:])):
                raise InvalidData('OVERLAPPING_BARS')
            frames[tf] = (times, bars)
    return history


def _market(symbol, frames, spec, cutoff):
    windows, calendar = {}, {}
    for tf, (times, bars) in frames.items():
        stop = bisect_right(times, cutoff)
        if stop < MIN_BARS or cutoff - times[stop - 1] >= PERIODS[tf]:
            return None
        past = times[stop - MIN_BARS:stop]
        if past[-1] - past[0] != (MIN_BARS - 1) * PERIODS[tf]:
            calendar[tf] = [[a, b] for a, b in spec.get('closed_intervals', {}).get(tf, [])
                            if past[0] <= timestamp(a) < timestamp(b) <= cutoff]
        windows[tf] = {'columns': list(FIELDS), 'rows': [bars[t][0] for t in past],
                       'quality': {'valid': True, 'stale': False}}
    bar, spread = frames['M15'][1][cutoff]
    bid = bar[4]
    ask = float(Decimal(str(bid)) + Decimal(str(spec['point'])) * Decimal(str(spread)))
    # The quote is a bar proxy, not a reconstruction of actual tick freshness.
    snap = {'symbol': symbol, 'source': 'HISTORICAL_BAR_PROXY', 'as_of_utc': utc(cutoff),
            'analysis_allowed': True, 'hold_reasons': [], 'timeframes': windows,
            'specs': {**spec, 'name': symbol, 'eligible_for_trade_analysis': True},
            'limits_points': {'max_spread': spec['max_spread']},
            'tick': {'time_utc': utc(cutoff), 'fresh': True, 'bid': bid,
                     'ask': ask, 'spread_points': spread}}
    return {'snapshot': snap, 'session_open': True, 'fee_points': spec['fee_points'],
            'max_volume': spec['max_volume'], 'closed_intervals': calendar}


def select(history, config, cutoff):
    """No target prices or future availability used to choose the two watchlists."""
    markets = []
    for symbol, frames in history.items():
        market = _market(symbol, frames, config['symbols'][symbol], cutoff)
        if market is None:
            return None, 'INCOMPLETE_HISTORY'
        markets.append(market)
    batch = {'suffix': config['suffix'], 'cutoff_utc': utc(cutoff), 'markets': markets}
    broad = scan(batch)
    for row in broad['rows']:
        if 'regime' not in row and row['reason'] not in {'MIN_VOLUME', 'SPREAD_LIMIT', 'NO_MOVEMENT'}:
            return None, row['reason']
    five = scan({**batch, 'markets': [m for m in markets if m['snapshot']['symbol'][:6] in LEGACY]})
    return {'five': five, 'wide': broad}, None


def _outcome(history, config, row, cutoff, *, direction=None, horizon=HORIZON):
    if type(horizon) is not int or horizon <= 0 or horizon % STEP:
        raise InvalidData('INVALID_OUTCOME_HORIZON')
    name = row['symbol']
    bars = history[name]['M15'][1]
    if any(t not in bars for t in range(cutoff + STEP, cutoff + horizon + 1, STEP)):
        return None
    bar, spread = bars[cutoff]
    spec = config['symbols'][name]
    if direction is None:
        direction = {'TRENDING_UP': 1, 'TRENDING_DOWN': -1}.get(row['regime']['H1'])
    if type(direction) is not int or direction not in (-1, 1):
        raise InvalidData('INVALID_OUTCOME_DIRECTION')
    side = direction
    dec = lambda value: Decimal(str(value))
    change = side * (dec(bars[cutoff + horizon][0][4]) - dec(bar[4]))
    cost = (dec(spread) + dec(spec['fee_points'])) * dec(spec['point'])
    return change > 0, float((change - cost) * 10000 / dec(bar[4]))


def _record(stats, result, history, config, t):
    stats['windows'] += 1
    if not result['shortlist']:
        stats['hold'] += 1
        return
    stats['selected'] += 1
    outcome = _outcome(history, config, result['rows'][0], t)
    if outcome is None:
        stats['unknown'] += 1
        return
    hit, bp = outcome
    stats['scored'] += 1
    stats['direction_hits'] += int(hit)
    stats['net_positive'] += int(bp > 0)
    stats['sum_bp'] += bp


def _summary(stats):
    n = stats['scored']
    return {**{k: stats[k] for k in ('windows', 'hold', 'selected', 'unknown', 'scored',
                                     'direction_hits', 'net_positive')},
            'mean_net_bp': round(stats['sum_bp'] / n, 5) if n else None,
            'net_positive_rate': stats['net_positive'] / n if n else None}


def evaluate(history, config, split):
    pivot = timestamp(split)
    if pivot % STEP:
        raise InvalidData('SPLIT_NOT_M15')
    # Use the common history bounds, not an intersection that hides interior holes.
    first = max(times[MIN_BARS - 1] for frames in history.values() for times, _ in frames.values())
    last = min(frames['M15'][0][-1] for frames in history.values())
    if not first < pivot < last:
        raise InvalidData('SPLIT_OUTSIDE_COMMON_HISTORY')
    report = {'scope': 'OFFLINE_BAR_PROXY_NOT_PNL', 'split_utc': utc(pivot),
              'symbols': sorted(history), 'first_ready_utc': utc(first), 'last_utc': utc(last),
              'step_m15': 4, 'horizon_m15': 4, 'purged': 0}
    periods = {phase: {k: Counter() for k in ('five', 'wide', 'extra_when_five_hold', 'skipped')}
               for phase in ('before', 'oos')}
    start = first + int((pivot - first) % HORIZON)
    for t in range(start, last + 1, HORIZON):
        if t < pivot <= t + HORIZON:
            report['purged'] += 1
            continue
        phase = periods['oos' if t >= pivot else 'before']
        results, reason = select(history, config, t)
        if reason:
            phase['skipped'][reason] += 1
            continue
        for key, result in results.items():
            _record(phase[key], result, history, config, t)
        if not results['five']['shortlist']:
            # Keep the actual top choice. Never substitute a runner-up after the fact.
            wide = results['wide']
            if wide['shortlist'] and wide['shortlist'][0][:6] not in LEGACY:
                _record(phase['extra_when_five_hold'], wide, history, config, t)
    for key, phase in periods.items():
        report[key] = {k: dict(v) if k == 'skipped' else _summary(v) for k, v in phase.items()}
    for group in ('five', 'wide', 'extra_when_five_hold'):
        stats = report['oos'][group]
        stats['status'] = 'INSUFFICIENT' if stats['scored'] < 15 else 'DESCRIPTIVE_ONLY'
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bars', type=Path, help='Local normalized CSV or JSONL')
    parser.add_argument('--specs', required=True, type=Path, help='Local per-symbol assumptions JSON')
    parser.add_argument('--split', required=True, help='Predeclared ISO timestamp at M15 boundary')
    args = parser.parse_args(argv)
    try:
        for path in (args.bars, args.specs):
            if path.drive.startswith('\\\\') or not path.is_file():
                raise InvalidData('LOCAL_FILE_REQUIRED')
        config = json.loads(args.specs.read_text(encoding='utf-8-sig'))
        history = load_history(_rows(args.bars), config)
        result = evaluate(history, config, args.split)
        print(json.dumps(result, allow_nan=False, indent=2))
    except InvalidData as exc:
        parser.error(str(exc))
    except (OSError, ValueError, KeyError, TypeError, ArithmeticError, csv.Error, AttributeError, RecursionError):
        parser.error('Invalid local history or symbol assumptions')


if __name__ == '__main__':
    main()
