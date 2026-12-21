"""Deterministic watchlists from supplied observations. No terminal, clock or execution path."""
from collections import defaultdict
from decimal import Decimal
from itertools import combinations
from math import fsum, isfinite, log
import re
from statistics import correlation, StatisticsError

from .profiles import _bucket
from .quality import InvalidData, PERIODS, number, read_bars, timestamp, utc, validate_quote
from .regime import MIN_BARS, describe
from .setups import detect

CURRENCIES = ('EUR', 'GBP', 'AUD', 'NZD', 'USD', 'CAD', 'CHF', 'JPY')
FX = tuple(a + b for a, b in combinations(CURRENCIES, 2))
UNIVERSE = FX + ('XAUUSD', 'XAGUSD', 'BTCUSD', 'ETHUSD')
MAX_AGE = 30
MIN_RR = 1.5
MIN_SCORE = 70
MAX_CORRELATION = 0.80


def _catalog(batch):
    """Use one suffix across the batch. Never choose duplicate feeds by arrival time."""
    markets = batch.get('markets')
    if not isinstance(markets, list) or len(markets) > 512:
        raise InvalidData('INVALID_CATALOG')
    catalog = defaultdict(list)
    suffixes = set()
    for market in markets:
        if not isinstance(market, dict) or not isinstance(market.get('snapshot'), dict):
            raise InvalidData('INVALID_MARKET')
        name = market['snapshot'].get('symbol')
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9._#-]{3,32}', name):
            raise InvalidData('INVALID_SYMBOL')
        if name[:6] in UNIVERSE:
            catalog[name].append(market)
            suffixes.add(name[6:])
    if 'suffix' not in batch and len(suffixes) > 1:
        raise InvalidData('AMBIGUOUS_SUFFIX')
    suffix = batch.get('suffix', next(iter(suffixes), ''))
    if not isinstance(suffix, str) or not re.fullmatch(r'[A-Za-z0-9._#-]{0,8}', suffix):
        raise InvalidData('INVALID_SUFFIX')
    return suffix, catalog


def _check_gaps(rows, tf, market):
    # 32 H4 candles span more than a 24/5 week. Accept only exact omissions
    # documented by the offline session calendar, never fill/interpolate them.
    period = PERIODS[tf]
    gaps = [(a.time + period, b.time) for a, b in zip(rows, rows[1:]) if b.time != a.time + period]
    if not gaps:
        return
    if tf == 'M15':  # returns and setup detection require matching consecutive slots
        raise InvalidData('GAP_M15')
    declared = market.get('closed_intervals', {}).get(tf, [])
    if not isinstance(declared, list) or len(declared) > 32:
        raise InvalidData('INVALID_CALENDAR')
    allowed = {(timestamp(start), timestamp(end)) for start, end in declared}
    if any((start, end) not in allowed or (end - start) % period or end - start > 72 * 3600
           for start, end in gaps):
        raise InvalidData('GAP_' + tf)


def _frames(market, cutoff):
    if market.get('session_open') is not True:
        raise InvalidData('SESSION_CLOSED_OR_UNKNOWN')
    snap = market['snapshot']
    observed = timestamp(snap['as_of_utc'])
    if not 0 <= cutoff - observed <= MAX_AGE:
        raise InvalidData('STALE_OR_FUTURE_SNAPSHOT')
    quote = validate_quote(snap, cutoff, MAX_AGE)
    if timestamp(quote['time_utc']) > observed:
        raise InvalidData('FUTURE_TICK')
    specs = snap['specs']
    if specs.get('name', snap['symbol']) != snap['symbol']:
        raise InvalidData('MISMATCHED_SYMBOL')
    if number(specs['volume_min'], positive=True) > number(market['max_volume'], positive=True):
        raise InvalidData('MIN_VOLUME')
    if 'fee_points' not in market:
        raise InvalidData('MISSING_COST')
    # Round-trip fees in points excluding spread. Do not silently assume free trades.
    spread = (quote['ask'] - quote['bid']) / specs['point']
    if spread > snap['limits_points']['max_spread'] + 1e-6:
        raise InvalidData('SPREAD_LIMIT')
    cost = number((max(spread, quote['spread_points']) + number(market['fee_points'])) * specs['point'])
    tick = Decimal(str(specs['trade_tick_size']))
    frames = {}
    for tf, period in PERIODS.items():
        rows = read_bars(snap['timeframes'][tf], tf, observed, cutoff)[-MIN_BARS:]
        if len(rows) < MIN_BARS:
            raise InvalidData('SHORT_HISTORY')
        if cutoff - (rows[-1].time + period) >= period:
            raise InvalidData('STALE_BARS')
        _check_gaps(rows, tf, market)
        for b in rows:
            for price in (b.open, b.high, b.low, b.close):
                _bucket(price, tick, 1)
        if not rows[-1].ticks:
            raise InvalidData('NO_TICKS')
        frames[tf] = rows
    return frames, quote, cost


def _atr(rows):
    return fsum(max(b.high, a.close) - min(b.low, a.close)
                for a, b in zip(rows[-15:-1], rows[-14:])) / 14


def _features(market, cutoff):
    frames, quote, cost = _frames(market, cutoff)
    m15, h1 = frames['M15'], frames['H1']
    atr = _atr(m15)
    if not atr:
        raise InvalidData('NO_MOVEMENT')
    if abs(quote['bid'] - m15[-1].close) > atr:
        raise InvalidData('PRICE_MOVED')
    states = {tf: describe(rows, tf) for tf, rows in frames.items()}
    direction = {'TRENDING_UP': 1, 'TRENDING_DOWN': -1}.get(states['H1']['regime'], 0)
    momentum = (m15[-1].close - m15[-5].close) / atr
    # Screening proxy only: H1 range vs one M15 ATR of noise, not a target or stop.
    rr = (min(_atr(h1), 2.5 * atr) - cost) / (atr + cost)
    number(abs(momentum))
    number(abs(rr))
    setup = None
    if direction:
        side = 'LONG' if direction == 1 else 'SHORT'
        watches = detect(m15, market['snapshot']['specs']['trade_tick_size'])
        setup = next((w['kind'] for w in watches if w['side'] == side and
                      w['kind'] in ('BREAKOUT_RETEST', 'TREND_PULLBACK')), None)
        if not setup and states['M15']['breakout'] == ('ABOVE' if direction == 1 else 'BELOW'):
            setup = 'BREAKOUT'
    reason = None
    if rr < MIN_RR:
        reason = 'LOW_NET_RR'
    elif not direction or any(s['regime'] != states['H1']['regime'] for s in states.values()):
        reason = 'WAIT_ALIGNMENT'
    elif direction * momentum <= 0:
        reason = 'WAIT_MOMENTUM'
    elif not setup:
        reason = 'WAIT_SETUP'
    details = {
        'regime': {tf: s['regime'] for tf, s in states.items()},
        'closed_utc': {tf: s['as_of_utc'] for tf, s in states.items()},
        'structure': states['M15']['structure'], 'setup': setup,
        'atr_m15': atr, 'momentum_atr': round(momentum, 3), 'net_rr': round(rr, 4),
        'spread_points': quote['spread_points'], 'fee_points': market['fee_points'],
        'cost_atr': round(number(cost / atr), 4), 'reason': reason,
    }
    returns = [log(b.close) - log(a.close) for a, b in zip(m15[-21:-1], m15[-20:])]
    change = 10000 * (log(h1[-1].close) - log(h1[-5].close))
    return details, direction, states['M15']['efficiency_20'], change, returns


def _score(row, direction, efficiency, strength):
    root = row['symbol'][:6]
    base, quote = root[:3], root[3:]
    relative = 5  # Neutral for non-FX or insufficient cross coverage.
    if root in FX and min(strength[c]['pairs'] for c in (base, quote)) >= 2:
        gap = direction * (strength[base]['bps'] - strength[quote]['bps'])
        relative = max(0, min(10, round(5 + gap / 2)))
    parts = {
        'alignment': 25, 'setup': 15 if row['setup'] == 'BREAKOUT' else 20,
        'efficiency': round(15 * efficiency),
        'momentum': min(15, round(7.5 * abs(row['momentum_atr']))),
        'net_rr': min(15, round(15 * row['net_rr'] / 2.5)), 'strength': relative,
    }
    row.update(points=parts, score=sum(parts.values()))
    if row['score'] < MIN_SCORE:
        row['reason'] = 'LOW_SCORE'


def _shortlist(ranked, returns):
    selected = []
    for rank, row in enumerate(ranked, 1):
        row['rank'] = rank
        name = row['symbol']
        if rank > 5:
            row['reason'] = 'OUTSIDE_TOP_5'
        elif len(selected) == 3:
            row['reason'] = 'TOP_3_FULL'
        else:
            for other in selected:
                try:
                    rho = correlation(returns[name], returns[other])
                except StatisticsError:
                    rho = None
                if rho is None or not isfinite(rho):
                    row.update(reason='UNKNOWN_CORRELATION', peer=other)
                    break
                if abs(rho) >= MAX_CORRELATION:
                    row.update(reason='CORRELATED', peer=other, correlation=round(rho, 4))
                    break
            else:
                selected.append(name)
                row['reason'] = 'WATCHLIST'
    return selected


def _scan(batch, cutoff, prior=None):
    suffix, catalog = _catalog(batch)
    if prior and suffix != prior['suffix']:
        raise InvalidData('CHANGED_SUFFIX')
    moves = {c: [] for c in CURRENCIES}
    rows, missing, candidates, returns = [], [], [], {}
    matched = 0
    names = prior['top5'] if prior else [root + suffix for root in UNIVERSE]
    for name in names:
        entries = catalog.get(name, [])
        if not entries:
            missing.append(name)
            continue
        matched += len(entries)
        row = {'symbol': name, 'score': None}
        rows.append(row)
        if len(entries) != 1:
            row['reason'] = 'DUPLICATE'
            continue
        try:
            details, direction, efficiency, change, series = _features(entries[0], cutoff)
        except InvalidData as exc:
            row['reason'] = str(exc)
            continue
        except (ArithmeticError, KeyError, TypeError, AttributeError, ValueError, OSError):
            row['reason'] = 'INVALID_MARKET'
            continue
        row.update(details)
        if name[:6] in FX:
            moves[name[:3]].append(change)
            moves[name[3:6]].append(-change)
        if not row['reason']:
            candidates.append((row, direction, efficiency))
            returns[name] = series
    strength = prior['strength'] if prior else {
        c: {'bps': round(fsum(v) / len(v), 3) if v else None, 'pairs': len(v)}
        for c, v in moves.items()
    }
    for row, direction, efficiency in candidates:
        _score(row, direction, efficiency, strength)
    ranked = sorted((r for r in rows if not r['reason']), key=lambda r: (-r['score'], r['symbol']))
    selected = _shortlist(ranked, returns)
    return {'scope': 'OFFLINE_WATCHLIST_ONLY', 'cutoff_utc': utc(cutoff), 'suffix': suffix,
            'status': 'WATCHLIST' if selected else 'HOLD', 'strength': strength,
            'strength_utc': prior['cutoff_utc'] if prior else utc(cutoff),
            'top5': [r['symbol'] for r in ranked[:5]], 'shortlist': selected,
            'missing': missing, 'ignored_count': len(batch['markets']) - matched,
            'rows': sorted(rows, key=lambda r: (r.get('rank', 99), r['symbol']))}


def _time(batch):
    if not isinstance(batch, dict):
        raise InvalidData('INVALID_BATCH')
    return timestamp(batch.get('cutoff_utc'))


def scan(batch):
    """Compare a single batch at a common cutoff."""
    return _scan(batch, _time(batch))


def replay_schedule(batches):
    """Stream replay events. No catch-up with stale data or confirmation on startup."""
    previous = broad_at = checked_at = last_close = None
    broad = None
    for batch in batches:
        now = _time(batch)
        if previous is not None and now <= previous:
            raise InvalidData('UNORDERED_REPLAY')
        previous = now
        # A new closing boundary forces a broad pass, even with irregular input.
        full = broad is None or now - broad_at >= 60 or now // 900 != broad_at // 900
        if not full and now - checked_at < 10:
            continue
        # No current bars at the boundary: retry discovery, rather than tracking
        # an empty priority set for a whole minute while the new bars arrive.
        if not full and not broad['top5']:
            if last_close and timestamp(last_close) == now // 900 * 900:
                continue
            full = True
        report = _scan(batch, now, None if full else broad)
        checked_at = now
        if full:
            if broad and broad['suffix'] != report['suffix']:
                raise InvalidData('CHANGED_SUFFIX')
            broad_at, broad = now, report
        # A clock boundary alone is not evidence that a candle actually arrived.
        closes = [r['closed_utc']['M15'] for r in report['rows'] if 'closed_utc' in r]
        closed = max(closes, default=None)
        fresh = bool(closed and last_close and closed != last_close)
        if closed:
            last_close = closed
        yield {**report, 'pass': 'BROAD' if full else 'PRIORITY',
               'new_m15_close': closed if fresh else None,
               'confirmed_watch': report['shortlist'][:] if fresh else []}
