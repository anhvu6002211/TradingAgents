"""Validate already-collected bridge snapshots. No terminal, system clock or network."""
from dataclasses import dataclass
from datetime import datetime, timezone
from math import isfinite

PERIODS = {'H4': 14400, 'H1': 3600, 'M15': 900}
FIELDS = ('time_utc', 'open', 'high', 'low', 'close', 'tick_volume')


@dataclass(frozen=True, slots=True)
class Bar:
    time: int  # UTC open, Unix seconds
    open: float
    high: float
    low: float
    close: float
    ticks: int


class InvalidData(ValueError):
    """Only constant reason codes (never raw input) leave the validation boundary."""


def timestamp(value: str) -> float:
    if not isinstance(value, str):
        raise InvalidData('INVALID_TIME')
    try:
        dt = datetime.fromisoformat(value)
        if dt.tzinfo is None:
            raise InvalidData('INVALID_TIME')
        return dt.timestamp()
    except (ValueError, OSError, OverflowError) as exc:
        raise InvalidData('INVALID_TIME') from exc


def utc(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat().replace('+00:00', 'Z')


def number(value, *, positive=False):
    if (type(value) not in (int, float) or not isfinite(value) or value < 0
            or (positive and value == 0)):
        raise InvalidData('INVALID_NUMBER')
    return value


def validate_quote(snapshot: dict, cutoff: float, max_tick_age: int) -> dict:
    if snapshot['analysis_allowed'] is not True or snapshot.get('hold_reasons'):
        raise InvalidData('UPSTREAM_HOLD')
    specs = snapshot['specs']
    if specs['eligible_for_trade_analysis'] is not True:
        raise InvalidData('INVALID_SPECS')
    point = number(specs['point'], positive=True)
    number(specs['trade_tick_size'], positive=True)
    tick = snapshot['tick']
    bid = number(tick['bid'], positive=True)
    ask = number(tick['ask'], positive=True)
    observed = timestamp(tick['time_utc'])
    if tick['fresh'] is not True or tick.get('problems') or not 0 <= cutoff - observed <= max_tick_age:
        raise InvalidData('INVALID_TICK_TIME')
    spread = number(tick['spread_points'])
    if ask < bid or abs((ask - bid) / point - spread) > 0.500001:
        raise InvalidData('INVALID_SPREAD')
    if spread > number(snapshot['limits_points']['max_spread']):
        raise InvalidData('SPREAD_LIMIT')
    return {'time_utc': utc(observed), 'bid': bid, 'ask': ask, 'spread_points': spread}


def read_bars(frame: dict, timeframe: str, as_of: float, cutoff: float) -> tuple[Bar, ...]:
    period = PERIODS[timeframe]
    quality, columns, rows = frame['quality'], frame['columns'], frame['rows']
    if quality['valid'] is not True or quality['stale'] is not False or quality.get('errors'):
        raise InvalidData('UPSTREAM_QUALITY')
    if not isinstance(columns, list) or len(set(columns)) != len(columns) or not set(FIELDS) <= set(columns):
        raise InvalidData('INVALID_COLUMNS')
    if not isinstance(rows, list) or not 1 <= len(rows) <= 2000 or quality.get('closed_count', len(rows)) != len(rows):
        raise InvalidData('INVALID_ROW_COUNT')
    indexes = [columns.index(k) for k in FIELDS]
    bars = []
    for row in rows:
        if not isinstance(row, (tuple, list)) or len(row) != len(columns):
            raise InvalidData('INVALID_ROW')
        time, o, h, low, c, volume = (row[i] for i in indexes)
        start = timestamp(time)
        # Broker H4 boundaries need not be multiples of four UTC hours.
        if start <= 0 or start % min(period, 3600) or start + period > as_of:
            raise InvalidData('UNALIGNED_OR_FORMING')
        if bars and start < bars[-1].time + period:
            raise InvalidData('UNORDERED_OR_OVERLAPPING')
        for value in (o, h, low, c):
            number(value, positive=True)
        if low > min(o, c) or h < max(o, c):
            raise InvalidData('INVALID_OHLC')
        if type(volume) is not int or not 0 <= volume <= 2**53 - 1:
            raise InvalidData('INVALID_TICK_VOLUME')
        bars.append(Bar(int(start), o, h, low, c, volume))
    last_close = bars[-1].time + period
    if cutoff - last_close > period + 180:
        raise InvalidData('STALE_BARS')
    for key, expected in [('last_closed_open_utc', bars[-1].time), ('last_closed_close_utc', last_close)]:
        if key in quality and timestamp(quality[key]) != expected:
            raise InvalidData('MISMATCHED_CANDLE_TIME')
    return tuple(bars)
