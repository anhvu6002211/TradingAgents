"""Read-only, deterministic context from an existing bridge-format snapshot."""
from copy import deepcopy
from functools import lru_cache
import json
import re

from .profiles import window
from .quality import InvalidData, PERIODS, number, read_bars, timestamp, utc, validate_quote
from .regime import alignment, describe

VERSION = 1
DAY = 86400
M15 = PERIODS['M15']


def _cached_regime(identity, timeframe, bars):
    return describe(bars, timeframe)


def _cached_profile(identity, bars, start, end, tick_size, width, area, developing):
    return window(bars, start, end, tick_size, width, area, developing=developing)


class ContextBuilder:
    """Use one instance per data feed. Only immutable closed bars enter the bounded caches."""

    def __init__(self, feed_id: str, *, capacity: int = 32):
        if not isinstance(feed_id, str) or not feed_id.strip() or len(feed_id) > 80:
            raise InvalidData('INVALID_FEED_ID')
        if type(capacity) is not int or not 1 <= capacity <= 128:
            raise InvalidData('INVALID_CACHE_SIZE')
        self._feed = feed_id  # Non-sensitive label, never a login or account number.
        self._regime = lru_cache(maxsize=capacity)(_cached_regime)
        self._profile = lru_cache(maxsize=capacity)(_cached_profile)

    def cache_info(self):
        return {'regime': self._regime.cache_info()._asdict(),
                'profile': self._profile.cache_info()._asdict()}

    def clear(self):
        self._regime.cache_clear()
        self._profile.cache_clear()

    def build(self, snapshot: dict, *, cutoff: float, max_tick_age: int = 30,
              profile_width: int | None = None, value_area: float = 0.68,
              sessions: dict[str, tuple[str, str]] | None = None) -> dict:
        """cutoff is Unix seconds at observation/replay time. Never use bars after as_of_utc."""
        try:
            number(cutoff, positive=True)
            if type(max_tick_age) is not int or not 1 <= max_tick_age <= 3600:
                raise InvalidData('INVALID_MAX_AGE')
            if profile_width is not None and (type(profile_width) is not int or profile_width < 1):
                raise InvalidData('INVALID_WIDTH')
            if number(value_area, positive=True) > 1:
                raise InvalidData('INVALID_VALUE_AREA')
            symbol, source = snapshot['symbol'], snapshot['source']
            if not isinstance(symbol, str) or not re.fullmatch(r'[A-Za-z0-9._#-]{3,32}', symbol):
                raise InvalidData('INVALID_SYMBOL')
            if not isinstance(source, str) or not source.strip() or len(source) > 160:
                raise InvalidData('INVALID_SOURCE')
            as_of = timestamp(snapshot['as_of_utc'])
            if not 0 <= cutoff - as_of <= max_tick_age:
                raise InvalidData('STALE_OR_FUTURE_SNAPSHOT')
            quote = validate_quote(snapshot, cutoff, max_tick_age)
            if timestamp(quote['time_utc']) > as_of:
                raise InvalidData('FUTURE_TICK')
            frames = {tf: read_bars(snapshot['timeframes'][tf], tf, as_of, cutoff) for tf in PERIODS}
            tick_size = snapshot['specs']['trade_tick_size']
            identity = (VERSION, self._feed, source, symbol, tick_size)
            regimes = {tf: self._regime(identity, tf, bars) for tf, bars in frames.items()}
            bars = frames['M15']
            # Each session sizes its own grid, never from later candles.
            end = int(as_of // M15) * M15
            day = end // DAY * DAY

            def period(start, stop, developing=False):
                rows = tuple(b for b in bars if start <= b.time < stop)
                return self._profile(identity, rows, start, stop, tick_size, profile_width,
                                     value_area, developing)

            periods = {'previous_utc_day': period(day - DAY, day),
                       'current_utc_day': period(day, end, True)}
            if sessions is not None:
                if not isinstance(sessions, dict) or len(sessions) > 8:
                    raise InvalidData('INVALID_SESSIONS')
                for name, bounds in sessions.items():
                    if (not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', name)
                            or name in periods or not isinstance(bounds, (tuple, list)) or len(bounds) != 2):
                        raise InvalidData('INVALID_SESSION')
                    start, stop = map(timestamp, bounds)
                    if start % M15 or stop % M15 or not 0 < stop - start <= DAY or start > end:
                        raise InvalidData('INVALID_SESSION_TIME')
                    periods[name] = period(int(start), min(int(stop), end), stop > end)

            rolling = period(bars[0].time, end, True)
            result = {
                'schema_version': VERSION, 'symbol': symbol, 'source': source, 'as_of_utc': utc(as_of),
                'quality': {'closed_candles_only': True, 'volume_type': 'broker_tick_volume',
                            'real_order_flow_available': False,
                            'gaps': {tf: sum(b.time - a.time != PERIODS[tf] for a, b in zip(rows, rows[1:]))
                                     for tf, rows in frames.items()},
                            'gap_details': {tf: snapshot['timeframes'][tf]['quality'].get('gap_details', [])[:32]
                                            for tf in PERIODS}},
                'quote': quote, 'regime': {**regimes, 'alignment': alignment(regimes)},
                'profile_method': {'timeframe': 'M15', 'distribution': 'uniform_across_touched_buckets',
                                   'width_mode': 'auto_per_window' if profile_width is None else 'fixed',
                                   'ticks_per_bucket': profile_width, 'value_area': value_area,
                                   'price_label': 'lower_edge', 'vwap_basis': 'HLC3_broker_tick_volume'},
                'm15_profile': rolling, 'sessions': periods,
                'order_flow': {'status': 'UNAVAILABLE', 'reason': 'NO_VERIFIED_AGGRESSOR_TICKS',
                               'delta': None, 'cvd': None, 'footprint': None, 'absorption': None},
            }
            json.dumps(result, allow_nan=False)
            return deepcopy(result)  # Callers cannot mutate another consumer's cached evidence.
        except InvalidData:
            raise
        except (KeyError, TypeError, ValueError, ArithmeticError, AttributeError, OSError) as exc:
            raise InvalidData('MALFORMED_SNAPSHOT') from exc


def build(snapshot: dict, *, cutoff: float, **options) -> dict:
    """One-off calculation with no cross-call state. For reuse, keep a ContextBuilder."""
    return ContextBuilder('single-snapshot').build(snapshot, cutoff=cutoff, **options)
