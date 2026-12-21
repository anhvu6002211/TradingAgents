"""Offline V1 and V3 replay. Rank once per decision, never per future horizon."""
from collections import Counter

from market_analysis.quality import InvalidData, utc
from market_analysis.scanner import _frames
from scanner_oos import HORIZON, LEGACY, STEP, _market, _outcome, _summary
from scanner_variants import EXPERIMENTS, _rank, observations

HOURS = (1, 4, 8)
MODELS = ('V1', 'V3')
GROUPS = ('five', 'wide', 'extra_when_five_hold')


class Sample:
    def __init__(self, hours):
        self.duration = hours * HORIZON
        self.until = 0
        self.stats = Counter()
        self.events = []

    def record(self, t, end, choice, history, config):
        self.stats['windows'] += 1
        if choice is None:
            self.stats['hold'] += 1
            return None
        self.stats['selected'] += 1
        if t + self.duration > end:
            self.stats['purged'] += 1
            return None
        if t < self.until:
            self.stats['overlap'] += 1
            return None
        # Unknown outcomes also reserve the slot, regardless of the next symbol.
        self.until = t + self.duration
        result = _outcome(history, config, choice, t, direction=choice['side'], horizon=self.duration)
        self._accept(t, choice, result)
        return (t, choice, result)

    def _accept(self, t, choice, result):
        self.events.append({'time': utc(t), 'symbol': choice['symbol'], 'side': choice['side'],
                            'net_bp': round(result[1], 5) if result is not None else None})
        if result is None:
            self.stats['unknown'] += 1
        else:
            hit, bp = result
            self.stats.update(scored=1, direction_hits=int(hit), net_positive=int(bp > 0), sum_bp=bp)

    def subset(self, accepted):
        # A true subset of wide, not an independently re-sampled opportunity.
        self.stats.update(windows=1, selected=1)
        self._accept(*accepted)

    def summary(self):
        return {**_summary(self.stats), 'overlap': self.stats['overlap'], 'purged': self.stats['purged'],
                'events': self.events,
                'status': 'INSUFFICIENT' if self.stats['scored'] < 15 else 'DESCRIPTIVE_ONLY'}


def _observed(history, config, t):
    available, failures = observations(history, config, t)
    # Spread/volume filters run before candle validation. A filtered quote is
    # still a HOLD only if its closed frames are complete. Never re-rank it.
    for name in list(available):
        if available[name][0] is not None:
            continue
        spec = config['symbols'][name]
        spread = history[name]['M15'][1][t][1]
        check = dict(spec, max_spread=spread + 1, max_volume=spec['volume_min'])
        try:
            _frames(_market(name, history[name], check, t), t)
        except InvalidData as exc:
            del available[name]
            failures[str(exc)] += 1
    return available, failures


def replay(history, config, start, end):
    if not (type(start) is type(end) is int and 0 < start < end and not (start % STEP or end % STEP)):
        raise InvalidData('INVALID_REPLAY_BOUNDS')
    samples = {key: {f'{h}h': {g: Sample(h) for g in GROUPS} for h in HOURS} for key in MODELS}
    coverage = {key: Counter() for key in MODELS}
    omitted = Counter()
    for t in range(start, end, STEP):
        available, failures = _observed(history, config, t)
        omitted.update(failures)
        five = {s: v for s, v in available.items() if s[:6] in LEGACY}
        for key in MODELS:
            stride, strict, rule = EXPERIMENTS[key]
            if (t - start) % stride:
                continue
            count = coverage[key]
            count['scheduled'] += 1
            if (strict and failures) or not five or len(available) == len(five):
                count['skipped'] += 1
                continue
            count['partial_five'] += int(len(five) < len(LEGACY))
            count['partial_wide'] += int(bool(failures))
            old, wide = _rank(five, rule), _rank(available, rule)
            full_hold = len(five) == len(LEGACY) and old is None
            count['full_five_hold'] += int(full_hold)
            for group in samples[key].values():
                group['five'].record(t, end, old, history, config)
                accepted = group['wide'].record(t, end, wide, history, config)
                if accepted and full_hold and wide['symbol'][:6] not in LEGACY:
                    group['extra_when_five_hold'].subset(accepted)
    models = {}
    for key, horizons in samples.items():
        models[key] = {'coverage': dict(coverage[key]), 'horizons': {
            h: {g: v.summary() for g, v in group.items()} for h, group in horizons.items()}}
    return {'models': models, 'omitted_symbol_slots': dict(omitted)}
