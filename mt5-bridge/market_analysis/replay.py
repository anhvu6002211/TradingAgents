"""Offline walk-forward evaluation of M15 descriptions, not trade or P&L simulation."""
from collections import Counter
from decimal import Decimal

from .profiles import _bucket, profile
from .quality import Bar, InvalidData, PERIODS, number, utc
from .regime import MIN_BARS, describe
from .setups import KINDS, detect

M15 = PERIODS['M15']
DIRECTIONS = {'TRENDING_UP': 1, 'TRENDING_DOWN': -1}


def _validate(rows, tick):
    previous = None
    for bar in rows:
        if not isinstance(bar, Bar) or type(bar.time) is not int or bar.time <= 0 or bar.time % M15:
            raise InvalidData('INVALID_M15_TIME')
        if previous is not None and bar.time <= previous:
            raise InvalidData('UNORDERED_OR_OVERLAPPING')
        previous = bar.time
        for price in (bar.open, bar.high, bar.low, bar.close):
            _bucket(number(price, positive=True), tick, 1)
        if not bar.low <= min(bar.open, bar.close) <= max(bar.open, bar.close) <= bar.high:
            raise InvalidData('INVALID_OHLC')
        if type(bar.ticks) is not int or not 0 <= bar.ticks <= 2**53 - 1:
            raise InvalidData('INVALID_TICK_VOLUME')
    utc(rows[-1].time + M15)


def _observe(history, tick_size):
    # Deliberately receives no future bars, even for automatic profile sizing.
    regime = describe(history, 'M15')
    result = profile(history, tick_size, None, 0.68)
    volume = result.get('tick_volume_profile', result)
    observation = {'as_of_utc': regime['as_of_utc'], 'regime': regime['regime'],
                   'close': history[-1].close}
    if volume['status'] == 'OK':
        observation['zone'] = {key: volume[key] for key in ('val', 'poc', 'vah')}
        observation['zone']['ticks_per_bucket'] = result['ticks_per_bucket']
    else:
        observation['zone'] = None
        observation['zone_reason'] = volume['reason']
    return observation


def _score(observation, target, tick):
    # One tick or more in the stated direction is a hit. Unchanged closes are misses.
    price = _bucket(target.close, tick, 1)
    delta = price - _bucket(observation['close'], tick, 1)
    direction = DIRECTIONS.get(observation['regime'])
    zone = observation['zone']
    inside = None
    if zone is not None:
        # VAL and VAH label bucket *lower* edges. Include the whole VAH bucket.
        low = _bucket(zone['val'], tick, 1)
        high = _bucket(zone['vah'], tick, 1) + zone['ticks_per_bucket']
        inside = low <= price < high
    return {'at_utc': utc(target.time + M15), 'change_ticks': delta,
            'direction_hit': None if direction is None else direction * delta > 0,
            'close_in_value_area': inside}


def _metric(hits, scored, eligible):
    return {'hits': hits, 'scored': scored, 'eligible': eligible,
            'rate': hits / scored if scored else None,
            'coverage': scored / eligible if eligible else None}


def replay(bars: tuple[Bar, ...], *, tick_size: float, history_bars: int = 64,
           horizon_bars: int = 4, step_bars: int = 1, include_checkpoints: bool = True) -> dict:
    """Replay one ordered series of closed M15 bars, timestamped by UTC open.

    Score the close exactly horizon_bars after each observation. Never bridge missing
    candles. Steps shorter than the horizon yield overlapping, not independent samples.
    Stability compares consecutive scheduled observations, not the future target.
    """
    if (type(history_bars) is not int or not MIN_BARS <= history_bars <= 2000
            or type(horizon_bars) is not int or horizon_bars < 1
            or type(step_bars) is not int or step_bars < 1 or type(include_checkpoints) is not bool):
        raise InvalidData('INVALID_REPLAY_PARAMETERS')
    if not isinstance(bars, (tuple, list)):
        raise InvalidData('INVALID_BARS')
    rows = tuple(bars)
    if len(rows) < history_bars + horizon_bars:
        raise InvalidData('INSUFFICIENT_HISTORY')
    try:
        tick = Decimal(str(number(tick_size, positive=True)))
        _validate(rows, tick)
    except (ArithmeticError, OSError) as exc:
        raise InvalidData('INVALID_REPLAY_DATA') from exc

    points = []
    regimes, unavailable = Counter(), Counter()
    setups = dict.fromkeys(KINDS, 0)
    directions = hits = zones = inside = pairs = stable = skipped = 0
    previous = None
    cutoffs = range(history_bars, len(rows) - horizon_bars + 1, step_bars)
    for stop in cutoffs:
        first = stop - history_bars
        target = rows[stop + horizon_bars - 1]
        # Ordered, aligned timestamps make this equality sufficient for contiguity.
        if target.time - rows[first].time != (history_bars + horizon_bars - 1) * M15:
            skipped += 1
            previous = None
            continue
        try:
            history = rows[first:stop]
            observed = _observe(history, tick_size)
            observed['watchlist'] = detect(history, tick_size)
            for setup in observed['watchlist']:
                setups[setup['kind']] += 1
            outcome = _score(observed, target, tick)
        except ArithmeticError as exc:
            raise InvalidData('INVALID_REPLAY_DATA') from exc
        state = observed['regime']
        regimes[state] += 1
        if outcome['direction_hit'] is not None:
            directions += 1
            hits += int(outcome['direction_hit'])
        if outcome['close_in_value_area'] is not None:
            zones += 1
            inside += int(outcome['close_in_value_area'])
        else:
            unavailable[observed['zone_reason']] += 1
        if previous is not None and rows[stop - 1].time - previous[0] == step_bars * M15:
            pairs += 1
            stable += int(state == previous[1])
        previous = rows[stop - 1].time, state
        if include_checkpoints:
            points.append({'observation': observed, 'outcome': outcome})

    count = len(cutoffs) - skipped
    if not count:
        raise InvalidData('NO_CONTIGUOUS_WINDOWS')
    report = {
        'schema_version': 1, 'timeframe': 'M15', 'tick_size': tick_size,
        'history_bars': history_bars, 'horizon_bars': horizon_bars, 'step_bars': step_bars,
        'candidates': len(cutoffs), 'evaluated': count, 'skipped_gaps': skipped,
        'regime_counts': dict(regimes), 'zone_unavailable': dict(unavailable),
        'setup_counts': setups, 'scope': 'M15_WATCHES_ONLY_NOT_TRADES',
        'direction': _metric(hits, directions, count),
        'close_in_value_area': _metric(inside, zones, count),
        'regime_stability': _metric(stable, pairs, count - 1),
    }
    if include_checkpoints:
        report['checkpoints'] = points
    return report
