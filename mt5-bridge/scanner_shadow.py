"""One short read-only observation. No scheduling, trading interface or credentials."""
from datetime import datetime, timedelta, timezone
import json
import logging
import os
from pathlib import Path
import sys
import time

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis import scanner as base
from market_analysis.quality import FIELDS, InvalidData, PERIODS, number, utc
from scanner_history import _bar, _connection
from scanner_hourly import FIVE, NAMES
from scanner_variants import _candidates
from readonly_guard import ReadOnlyMt5

# Per-symbol M15 median and exclusive p95 in points, from the frozen calibration.
# ETH had zero historical spread: no free-cost assumption or trading eligibility.
LIMITS = {
    'EURGBP': (13, 25), 'EURAUD': (17, 25), 'EURNZD': (22, 54), 'EURUSD': (8, 8),
    'EURCAD': (15, 15), 'EURCHF': (16, 25), 'EURJPY': (16, 35), 'GBPAUD': (21, 25),
    'GBPNZD': (24, 58), 'GBPUSD': (10, 10), 'GBPCAD': (18, 28), 'GBPCHF': (15, 36),
    'GBPJPY': (20, 68), 'AUDNZD': (18, 32), 'AUDUSD': (9, 9), 'AUDCAD': (18, 18),
    'AUDCHF': (9, 18), 'AUDJPY': (11, 45), 'NZDUSD': (14, 14), 'NZDJPY': (14, 43),
    'USDCAD': (16, 25), 'USDCHF': (13, 13), 'USDJPY': (10, 10), 'CADJPY': (11, 25),
    'CHFJPY': (21, 46.05), 'XAUUSD': (200, 280), 'XAGUSD': (17, 30),
    'BTCUSD': (640, 1400), 'ETHUSD': (0, 0),
}


def closures(name, now):
    """Allow only exact regular breaks. Never infer holidays from missing data."""
    result = {'H1': [], 'H4': []}
    if name[:6] in ('BTCUSD', 'ETHUSD'):
        return result
    metal = name[:6] in ('XAUUSD', 'XAGUSD')
    today = datetime.fromtimestamp(now, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    for i in range(12):
        day = today - timedelta(days=i)
        # US daylight time: second Sunday in March through first Sunday in November.
        def close(d):
            march = d.replace(month=3, day=8)
            nov = d.replace(month=11, day=1)
            summer = march + timedelta(days=6-march.weekday()) <= d < nov + timedelta(days=6-nov.weekday())
            return int(d.timestamp()) + (21 if summer else 22) * 3600
        if day.weekday() == 4:
            result['H1'].append([utc(close(day)), utc(close(day + timedelta(days=2)) + 3600 * metal)])
            result['H4'].append([utc(day.timestamp() + 86400), utc(day.timestamp() + 244800)])
        elif metal and day.weekday() < 4:
            result['H1'].append([utc(close(day)), utc(close(day) + 3600)])
    return result


def quote(api, name, now):
    tick = api.symbol_info_tick(name)
    if tick is None or not 0 <= now - tick.time <= 30:
        raise InvalidData('STALE_TICK')
    bid, ask = number(tick.bid, positive=True), number(tick.ask, positive=True)
    if bid >= ask:
        raise InvalidData('INVALID_QUOTE')
    return dict(bid=bid, ask=ask, time=int(tick.time)*1000)


def snapshot(api, name, cutoff):
    info = api.symbol_info(name)
    if not info or info.name != name or info.trade_mode != 4:
        raise InvalidData('UNAVAILABLE')
    root = name[:6]
    point = 0.001 if root.endswith('JPY') or root in ('XAUUSD','XAGUSD') else 0.01 if root in ('BTCUSD','ETHUSD') else 0.00001
    if info.point != point or info.trade_tick_size != point:
        raise InvalidData('CONTRACT_CHANGED')
    frames = {}
    for tf, period in PERIODS.items():
        raw = api.copy_rates_from_pos(name, getattr(api, 'TIMEFRAME_' + tf), 0, base.MIN_BARS + 2)
        if raw is None:
            raise InvalidData('NO_BARS')
        rows = []
        for candle in raw:
            start, b = _bar(candle, period, 0)
            if start + period <= cutoff:
                rows.append([utc(start), *(b[key] for key in FIELDS[1:])])
        frames[tf] = dict(columns=list(FIELDS), rows=rows[-base.MIN_BARS:], quality=dict(valid=True, stale=False))
    q = quote(api, name, cutoff)
    median, limit = LIMITS[root]
    specs = dict(name=name, point=point, trade_tick_size=point, volume_min=info.volume_min,
                 eligible_for_trade_analysis=True)
    tick = dict(time_utc=utc(q['time']/1000), fresh=True, bid=q['bid'], ask=q['ask'],
                spread_points=round((q['ask'] - q['bid']) / point, 6))
    snap = dict(symbol=name, specs=specs, tick=tick, timeframes=frames, as_of_utc=utc(cutoff),
                limits_points=dict(max_spread=limit), analysis_allowed=True, hold_reasons=[])
    return dict(snapshot=snap, session_open=True, closed_intervals=closures(name, cutoff),
                fee_points=median / 4, max_volume=info.volume_min)


TOP1_SCORE = 60
TOP1_RR = 1.2


def candidate(market, cutoff, features, relaxed=False):
    if not relaxed:
        return _candidates(market, cutoff, features).get('V3')
    from scanner_variants import DIRECTION, _flexible, describe
    row, _, efficiency, _, returns = features
    states = row['regime']
    frames, _, cost = base._frames(market, cutoff)
    side = DIRECTION.get(states['H4'])
    if states['H4'] in ('RANGING', 'UNCLEAR'):
        structure = describe(frames['H1'], 'H1')['structure']
        side = {'HH_HL': 1, 'LH_LL': -1}.get(structure)
    if not side:
        return None
    setup = _flexible(frames, states, side)
    atr = row['atr_m15']
    rr = (min(base._atr(frames['H1']), 2.5 * atr) - cost) / (atr + cost)
    if setup and rr >= TOP1_RR:
        return ({**row, 'setup': setup, 'reason': None}, side, efficiency, returns)
    return None


def score(row, side, efficiency, strength, relaxed=False):
    base._score(row, side, efficiency, strength)
    if relaxed and row['reason'] == 'LOW_SCORE' and row['score'] >= TOP1_SCORE:
        row['reason'] = None


def rank(markets, cutoff, primary=FIVE, *, relaxed=False):
    moves = {c: [] for c in base.CURRENCIES}
    choices = {}
    valid = 0
    extras = 0
    for name, market in markets.items():
        try:
            features = base._features(market, cutoff)
            choice = candidate(market, cutoff, features, relaxed)
        except InvalidData:
            continue
        valid += 1
        if name not in primary:
            extras += 1
        if name[:6] in base.FX:
            moves[name[:3]].append(features[3])
            moves[name[3:6]].append(-features[3])
        if choice and name not in primary:
            choices[name] = choice
    strength = {c: {'bps': round(base.fsum(v) / len(v), 3) if v else None, 'pairs': len(v)}
                for c, v in moves.items()}
    ranked, series = [], {}
    for name, (details, side, efficiency, returns) in choices.items():
        row = dict(details, symbol=name, side=side)
        score(row, side, efficiency, strength, relaxed)
        if row['reason'] is None:
            ranked.append(row)
            series[name] = returns
    ranked.sort(key=lambda r: (-r['score'], r['symbol']))
    selected = base._shortlist(ranked, series)
    rows = []
    for r in ranked:
        if r['symbol'] not in selected:
            continue
        market = markets[r['symbol']]
        snap = market['snapshot']
        rows.append(dict(symbol=r['symbol'], side=r['side'], score=r['score'], rr=r['net_rr'],
                         entry=snap['tick']['ask' if r['side'] == 1 else 'bid'],
                         fee=market['fee_points'] * snap['specs']['point']))
    return {'valid': valid, 'rows': rows,
            'funnel': {'extras': extras, 'setup': len(choices), 'score': len(ranked), 'shortlist': len(rows)}}


def observe(api, request, now=time.time):
    quotes, markets = {}, {}
    for name in request['quotes']:
        try:
            quotes[name] = quote(api, name, int(now()))
        except InvalidData:
            continue
    if request['scan']:
        for name in NAMES:
            try:
                markets[name] = snapshot(api, name, int(now()))
            except InvalidData:
                continue
    cutoff = int(now())
    result = rank(markets, cutoff) if request['scan'] else {'valid': 0, 'rows': []}
    return dict(result, at=cutoff * 1000, quotes=quotes)


def main():
    demo = sys.argv[1:] == ['--scanner-demo-readonly']
    if ((not demo and sys.argv[1:] != ['--shadow-readonly']) or os.getenv('MT5_READONLY_ACCOUNT') != ('demo' if demo else 'real')
            or os.getenv('MT5_ALLOWED_SYMBOLS') != ','.join(NAMES) or os.getenv('MT5_TRADING_ENABLED') != '0'):
        raise InvalidData('READ_ONLY_REQUIRED')
    request = json.loads(sys.stdin.buffer.readline(4096))
    if (type(request['scan']) is not bool or not isinstance(request['quotes'], list)
            or len(request['quotes']) > 24 or not set(request['quotes']) <= set(NAMES) - FIVE
            or not (request['scan'] or request['quotes'])):
        raise InvalidData('INVALID_REQUEST')
    conn = _connection()
    try:
        api = conn.ensure()
        if not isinstance(api, ReadOnlyMt5) or Path(api.terminal_info().path) != Path(os.environ['MT5_TERMINAL_PATH']).parent:
            raise InvalidData('TERMINAL_MISMATCH')
        if demo and api.account_info().server != os.environ['MT5_SERVER']:
            raise InvalidData('DEMO_SERVER_MISMATCH')
        result = observe(api, request)
        if not conn._healthy()[0] or conn.reconnects or (demo and api.account_info().server != os.environ['MT5_SERVER']):
            raise InvalidData('CONNECTION_CHANGED')
    finally:
        conn.shutdown()
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    logging.disable(logging.CRITICAL)
    try:
        main()
    except Exception:
        sys.exit(2)
