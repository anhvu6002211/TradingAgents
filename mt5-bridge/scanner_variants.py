"""Exploratory replay only. Compare cadence, coverage, alignment and structural R/R.

All models see the same closed candles. There is no terminal or order interface.
"""
import argparse
from collections import Counter
from math import fsum
import json
from pathlib import Path
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis import scanner as base
from market_analysis.quality import InvalidData, timestamp, utc
from market_analysis.regime import describe
from scanner_oos import HORIZON, LEGACY, STEP, _market, _outcome, _rows, _summary, load_history

# (stride, require all symbols, rule). V1 and V2_strict are coverage controls.
EXPERIMENTS = {
    'V1': (HORIZON, True, 'V2'), 'H1_available': (HORIZON, False, 'V2'),
    'V2_strict': (STEP, True, 'V2'), 'V2': (STEP, False, 'V2'),
    'V3': (STEP, False, 'V3'), 'V4': (STEP, False, 'V4'), 'V5': (STEP, False, 'V5'),
}
DIRECTION = {'TRENDING_UP': 1, 'TRENDING_DOWN': -1}
FILTERED = {'MIN_VOLUME', 'SPREAD_LIMIT', 'NO_MOVEMENT'}


def structural_rr(h1, m15, side, tick, cost):
    """Nearest H1 swing confirmed by two closed bars on each side; no extrapolation."""
    price = m15[-1].close
    levels = [b.high if side > 0 else -b.low for b in h1]
    distances = [v - side * price for i, v in enumerate(levels)
                 if 2 <= i < len(levels) - 2 and v > side * price
                 and v > max(levels[i-2:i] + levels[i+1:i+3])]
    if not distances:
        return None
    extreme = min(b.low for b in m15[-4:]) if side > 0 else max(b.high for b in m15[-4:])
    risk = max(side * (price - extreme) + tick, base._atr(m15) / 2)
    reward = min(min(distances), base._atr(h1))
    return (reward - cost) / (risk + cost)


def _flexible(frames, states, side):
    h1 = describe(frames['H1'], 'H1')
    if h1['structure'] != ('HH_HL' if side > 0 else 'LH_LL'):
        return None
    for tf in ('H1', 'M15'):
        if states[tf] == 'VOLATILE' or DIRECTION.get(states[tf]) == -side:
            return None
    bars = frames['M15']
    prev, last = bars[-2:]
    if side * (last.close - last.open) <= 0 or side * (last.close - bars[-5].close) <= 0:
        return None
    edge = max(b.high for b in bars[-22:-2]) if side > 0 else min(b.low for b in bars[-22:-2])
    if (side * (prev.close - edge) > 0 and last.low <= edge <= last.high
            and side * (last.close - edge) > 0):
        return 'BREAKOUT_RETEST'
    reclaim = prev.high if side > 0 else prev.low
    if side * (prev.close - prev.open) < 0 and side * (last.close - reclaim) > 0:
        return 'TREND_PULLBACK'
    prior = max(b.high for b in bars[-21:-1]) if side > 0 else min(b.low for b in bars[-21:-1])
    return 'BREAKOUT' if side * (last.close - prior) > 0 else None


def _candidates(market, t, features):
    row, direction, efficiency, _, returns = features
    states = row['regime']
    side = DIRECTION.get(states['H4'])
    choices = {}
    if not side:
        return choices
    if row['reason'] is None:
        choices['V2'] = (row, direction, efficiency, returns)
    frames, quote, cost = base._frames(market, t)
    bars = frames['M15']
    strict = (direction == side == DIRECTION.get(states['M15']) and row['setup']
              and side * (bars[-1].close - bars[-5].close) > 0)
    flex = _flexible(frames, states, side)
    if not (strict or flex):
        return choices
    tick = market['snapshot']['specs']['trade_tick_size']
    proxy = (min(base._atr(frames['H1']), 2.5 * row['atr_m15']) - cost) / (row['atr_m15'] + cost)
    structural = structural_rr(frames['H1'], bars, side, tick, cost)
    for key, setup, rr in [('V3', flex, proxy), ('V4', row['setup'] if strict else None, structural),
                           ('V5', flex, structural)]:
        if setup and rr is not None and rr >= base.MIN_RR:
            choices[key] = ({**row, 'setup': setup, 'reason': None, 'net_rr': round(rr, 4)},
                            side, efficiency, returns)
    return choices


def observations(history, config, t):
    available, failures = {}, Counter()
    for name, frames in history.items():
        market = _market(name, frames, config['symbols'][name], t)
        if market is None:
            failures['INCOMPLETE_HISTORY'] += 1
            continue
        try:
            features = base._features(market, t)
        except InvalidData as exc:
            if str(exc) in FILTERED:
                available[name] = (None, {})  # observed and filtered, not a missing quote
            else:
                failures[str(exc)] += 1
            continue
        available[name] = (features[3], _candidates(market, t, features))
    return available, failures


def _rank(available, rule):
    moves = {c: [] for c in base.CURRENCIES}
    for name, (change, _) in available.items():
        if name[:6] in base.FX and change is not None:
            moves[name[:3]].append(change)
            moves[name[3:6]].append(-change)
    strength = {c: {'bps': round(fsum(v) / len(v), 3) if v else None, 'pairs': len(v)}
                for c, v in moves.items()}
    ranked, series = [], {}
    for name, (_, choices) in available.items():
        if rule not in choices:
            continue
        details, side, efficiency, returns = choices[rule]
        row = dict(details, symbol=name, side=side)
        base._score(row, side, efficiency, strength)
        if row['reason'] is None:
            ranked.append(row)
            series[name] = returns
    ranked.sort(key=lambda r: (-r['score'], r['symbol']))
    shortlist = base._shortlist(ranked, series)
    return ranked[0] if shortlist else None


class Sample:
    def __init__(self):
        self.stats = Counter()
        self.until = 0
        self.events = []

    def record(self, t, choice, history, config):
        self.stats['windows'] += 1
        if choice is None:
            self.stats['hold'] += 1
            return False
        self.stats['selected'] += 1
        if t < self.until:
            self.stats['overlap'] += 1
            return False
        self.until = t + HORIZON
        # V3/V5 use H4 direction even if H1 is not trending. Preserve actual regimes.
        side = choice['side']
        outcome = _outcome(history, config, choice, t, direction=side)
        self.events.append({'time': utc(t), 'symbol': choice['symbol'], 'side': side,
                            'net_bp': round(outcome[1], 5) if outcome else None})
        if outcome is None:
            self.stats['unknown'] += 1
        else:
            hit, bp = outcome
            self.stats.update(scored=1, direction_hits=int(hit), net_positive=int(bp > 0), sum_bp=bp)
        return True

    def summary(self):
        return {**_summary(self.stats), 'overlap': self.stats['overlap'], 'events': self.events,
                'status': 'INSUFFICIENT' if self.stats['scored'] < 15 else 'EXPLORATORY_ONLY'}


def compare(history, config, split):
    start = int(timestamp(split))
    if timestamp(split) != start or start % STEP:
        raise InvalidData('SPLIT_NOT_M15')
    end = min(frames['M15'][0][-1] for frames in history.values())
    if not max(times[base.MIN_BARS-1] for fs in history.values() for times, _ in fs.values()) < start < end:
        raise InvalidData('SPLIT_OUTSIDE_COMMON_HISTORY')
    samples = {key: {g: Sample() for g in ('five', 'wide', 'extra_when_five_hold')} for key in EXPERIMENTS}
    counts = {key: Counter() for key in EXPERIMENTS}
    omitted = Counter()
    for t in range(start, end + 1, STEP):
        available, failures = observations(history, config, t)
        omitted.update(failures)
        five = {s: v for s, v in available.items() if s[:6] in LEGACY}
        cache = {}
        for key, (stride, strict, rule) in EXPERIMENTS.items():
            if (t - start) % stride:
                continue
            count = counts[key]
            count['scheduled'] += 1
            if (strict and failures) or not five or len(available) == len(five):
                count['skipped'] += 1
                continue
            if len(five) < len(LEGACY):
                count['partial_five'] += 1
            if failures:
                count['partial_wide'] += 1
            if rule not in cache:
                cache[rule] = (_rank(five, rule), _rank(available, rule))
            old, wide = cache[rule]
            group = samples[key]
            group['five'].record(t, old, history, config)
            accepted = group['wide'].record(t, wide, history, config)
            if len(five) == len(LEGACY) and old is None:
                count['full_five_hold'] += 1
                if accepted and wide['symbol'][:6] not in LEGACY:
                    group['extra_when_five_hold'].record(t, wide, history, config)
    return {'scope': 'EXPLORATORY_ONLY_NOT_PNL', 'split_utc': utc(start), 'last_utc': utc(end),
            'omitted_symbol_slots': dict(omitted), 'symbols': sorted(history),
            'models': {k: {'coverage': dict(counts[k]), **{g: v.summary() for g, v in groups.items()}}
                       for k, groups in samples.items()}}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bars', type=Path)
    parser.add_argument('--specs', type=Path, required=True)
    parser.add_argument('--split', required=True)
    args = parser.parse_args(argv)
    try:
        for p in (args.bars, args.specs):
            if p.drive.startswith('\\\\') or not p.is_file():
                raise InvalidData('LOCAL_FILE_REQUIRED')
        config = json.loads(args.specs.read_text(encoding='utf-8-sig'))
        result = compare(load_history(_rows(args.bars), config), config, args.split)
        print(json.dumps(result, allow_nan=False, indent=2))
    except InvalidData as exc:
        parser.error(str(exc))
    except (OSError, KeyError, TypeError, ArithmeticError, ValueError, AttributeError):
        parser.error('Invalid local history or assumptions')


if __name__ == '__main__':
    main()
