"""Profiles from closed M15 bars only. No signed trades or real volume are inferred."""
from decimal import Decimal, ROUND_HALF_UP
from math import fsum, isclose

from .quality import Bar, InvalidData, utc

MAX_LEVELS = 4096


def _bucket(price: float, tick: Decimal, width: int) -> int:
    units = Decimal(str(price)) / tick
    aligned = units.to_integral_value(rounding=ROUND_HALF_UP)
    if abs(units - aligned) > Decimal('0.000001'):
        raise InvalidData('PRICE_OFF_TICK_GRID')
    return int(aligned) // width


def histogram(bars: tuple[Bar, ...], tick_size: float, width: int):
    """Use integer price buckets. A candle contributes exactly its tick count in total."""
    tick = Decimal(str(tick_size))
    spans = [(_bucket(b.low, tick, width), _bucket(b.high, tick, width)) for b in bars]
    first = min(lo for lo, _ in spans)
    size = max(hi for _, hi in spans) - first + 1
    if size > MAX_LEVELS:
        raise InvalidData('TOO_MANY_LEVELS')
    volume = [0.0] * size
    tpo = [0] * size
    for b, (lo, hi) in zip(bars, spans):
        share = b.ticks / (hi - lo + 1)
        for level in range(lo - first, hi - first + 1):
            volume[level] += share
            tpo[level] += 1
    if not isclose(fsum(volume), sum(b.ticks for b in bars), rel_tol=1e-12):
        raise InvalidData('VOLUME_MISMATCH')
    return first, volume, tpo


def _nodes(weights: list, top: bool) -> list[int]:
    # Collapse flat peaks/valleys, excluding endpoints and unvisited prices.
    indexes = []
    left = 1
    while left < len(weights) - 1:
        right = left
        while right + 1 < len(weights) and weights[right + 1] == weights[left]:
            right += 1
        if right + 1 == len(weights):
            break
        value = weights[left]
        a, b = weights[left - 1], weights[right + 1]
        if value > 0 and ((top and value > max(a, b)) or (not top and value < min(a, b))):
            indexes.append((left + right) // 2)
        left = right + 1
    return sorted(indexes, key=lambda i: -weights[i] if top else weights[i])[:3]


def summarize(weights: list, first: int, step: Decimal, area: float) -> dict:
    total = fsum(weights)
    if not total:
        return {'status': 'UNAVAILABLE', 'reason': 'ZERO_TICK_VOLUME'}
    # Price labels are lower edges. Ties: lower POC, then expand down first.
    poc = max(range(len(weights)), key=weights.__getitem__)
    lo = hi = poc
    mass = weights[poc]
    while mass < area * total and (lo > 0 or hi + 1 < len(weights)):
        if lo > 0 and (hi + 1 == len(weights) or weights[lo - 1] >= weights[hi + 1]):
            lo -= 1
            mass += weights[lo]
        else:
            hi += 1
            mass += weights[hi]

    def price(i):
        return float((first + i) * step)

    return {'status': 'OK', 'poc': price(poc), 'val': price(lo), 'vah': price(hi),
            'area_share': round(mass / total, 6), 'total': round(total),
            'hvn': [price(i) for i in _nodes(weights, True)],
            'lvn': [price(i) for i in _nodes(weights, False)]}


def _auto_width(bars: tuple[Bar, ...], tick: Decimal) -> int:
    """Keep one tick per bucket when possible, accounting for grid alignment."""
    low = _bucket(min(b.low for b in bars), tick, 1)
    high = _bucket(max(b.high for b in bars), tick, 1)
    span = high - low
    width = span // MAX_LEVELS + 1
    if high // width - low // width >= MAX_LEVELS:
        # A partial bucket at each edge can require one more level.
        width = (span + MAX_LEVELS - 2) // (MAX_LEVELS - 1)
    return width


def profile(bars: tuple[Bar, ...], tick_size: float, width: int | None, area: float) -> dict:
    tick = Decimal(str(tick_size))
    try:
        if width is None:
            width = _auto_width(bars, tick)
        step = tick * width
        first, weights, visits = histogram(bars, tick_size, width)
    except InvalidData as exc:
        return {'status': 'UNAVAILABLE', 'reason': str(exc)}
    total = sum(b.ticks for b in bars)
    vwap = fsum(((b.high + b.low + b.close) / 3) * b.ticks for b in bars) / total if total else None
    return {
        'status': 'OK' if total else 'PARTIAL', 'bars': len(bars),
        'start_utc': utc(bars[0].time), 'end_utc': utc(bars[-1].time + 900),
        'ticks_per_bucket': width, 'bucket_size': float(step), 'levels': len(weights),
        'tick_volume_profile': summarize(weights, first, step, area),
        'tpo': summarize(visits, first, step, area),
        'tick_weighted_vwap': vwap,
    }


def window(bars: tuple[Bar, ...], start: int, end: int, tick_size: float, width: int | None,
           area: float, *, developing=False) -> dict:
    """Never quietly relabel partial or gapped history as a full session."""
    rows = tuple(b for b in bars if start <= b.time < end)
    period = 900
    expected = (end - start) // period
    if not rows or len(rows) != expected or any(b.time != start + i * period for i, b in enumerate(rows)):
        return {'status': 'UNAVAILABLE', 'reason': 'INCOMPLETE_WINDOW' if expected else 'NO_CLOSED_BARS',
                'bars': len(rows), 'expected': expected}
    result = profile(rows, tick_size, width, area)
    if developing and result['status'] != 'UNAVAILABLE':
        previous = profile(rows[:-1], tick_size, width, area) if len(rows) > 1 else {}
        current_poc = result['tick_volume_profile'].get('poc')
        old_poc = previous.get('tick_volume_profile', {}).get('poc')
        result['developing_poc'] = {'current': current_poc, 'previous': old_poc}
    return result
