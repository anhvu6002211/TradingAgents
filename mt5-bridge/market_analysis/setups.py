"""M15 watch levels, never executable decisions. Inputs are validated closed bars."""
from decimal import Decimal

from .profiles import profile
from .quality import Bar, PERIODS, number
from .regime import MIN_BARS, describe

KINDS = ('TREND_PULLBACK', 'BREAKOUT_RETEST', 'RANGE_REVERSAL', 'VWAP_REVERSION', 'LIQUIDITY_SWEEP')


def detect(bars: tuple[Bar, ...], tick_size: float) -> list[dict]:
    """Use only the supplied history. Trigger = subsequent break of the signal bar.

    Compare the last two bars to the preceding 20; the reversal itself must not
    define its own range or VWAP. Never bridge a missing or off-grid bar.
    """
    number(tick_size, positive=True)
    if len(bars) < MIN_BARS or any(b.time - a.time != PERIODS['M15'] for a, b in zip(bars, bars[1:])):
        return []
    if any(not (0 < b.low <= min(b.open, b.close) <= max(b.open, b.close) <= b.high)
           or b.ticks < 0 for b in bars):
        return []
    state = describe(bars, 'M15')
    previous, last = bars[-2:]
    base = bars[-22:-2]
    low, high = min(b.low for b in base), max(b.high for b in base)
    if high <= low or last.close == last.open or not last.ticks:
        return []
    reference = profile(base, tick_size, None, 0.68)
    if reference['status'] != 'OK':
        return []
    vwap = reference['tick_weighted_vwap']
    up = last.close > last.open
    extreme = min(last.low, previous.low) if up else max(last.high, previous.high)
    step = Decimal(str(tick_size)) * (1 if up else -1)
    trigger = float(Decimal(str(last.high if up else last.low)) + step)
    stop = float(Decimal(str(extreme)) - step)
    if min(trigger, stop) <= 0 or (trigger <= stop if up else trigger >= stop):
        return []
    setups = []

    def watch(kind, evidence):
        setups.append({'kind': kind, 'status': 'WATCHLIST', 'side': 'LONG' if up else 'SHORT',
                       'timeframe': 'M15', 'as_of_utc': state['as_of_utc'], 'evidence': evidence,
                       'trigger': trigger, 'invalidation': extreme, 'stop': stop})

    trend = 'TRENDING_UP' if up else 'TRENDING_DOWN'
    pullback = (previous.close < previous.open and last.close > previous.high if up else
                previous.close > previous.open and last.close < previous.low)
    if state['regime'] == trend and pullback:
        watch('TREND_PULLBACK', 'COUNTER_BAR_RECLAIMED')
    if (previous.close > high and last.low <= high < last.close if up else
            previous.close < low and last.high >= low > last.close):
        watch('BREAKOUT_RETEST', 'PRIOR_BREAK_LEVEL_HELD')
    edge = (high - low) / 5
    if state['regime'] == 'RANGING' and (low <= last.low < low + edge < last.close <= high if up else
                                         high >= last.high > high - edge > last.close >= low):
        watch('RANGE_REVERSAL', 'OUTER_FIFTH_RECLAIMED')
    if (previous.close < vwap - edge and previous.close < last.close <= vwap if up else
            previous.close > vwap + edge and previous.close > last.close >= vwap):
        watch('VWAP_REVERSION', 'RETURN_TOWARD_PRIOR_VWAP')
    if low <= previous.close <= high and low < last.close < high and (last.low < low if up else last.high > high):
        watch('LIQUIDITY_SWEEP', 'WICK_OUTSIDE_CLOSE_INSIDE')
    return setups
