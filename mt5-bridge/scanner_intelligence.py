"""Optional REAL Shadow observer. The V3 selector remains the only source of rows."""
import json
import logging
import os
from pathlib import Path
import sys
import time

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import scanner_shadow as v3
from scanner_variants import DIRECTION, _flexible, describe
from market_analysis import scanner as base
from market_analysis.quality import InvalidData


# Never forward exception messages, broker metadata or raw quotes to the dashboard.
ERRORS = set('''STALE_TICK INVALID_QUOTE UNAVAILABLE CONTRACT_CHANGED NO_BARS GAP_M15 GAP_H1 GAP_H4
    STALE_OR_FUTURE_SNAPSHOT FUTURE_TICK MIN_VOLUME MISSING_COST SPREAD_LIMIT SHORT_HISTORY
    STALE_BARS NO_TICKS NO_MOVEMENT PRICE_MOVED INVALID_SPREAD INVALID_OHLC INVALID_TICK_TIME
    INVALID_TICK_VOLUME UNALIGNED_OR_FORMING INVALID_NUMBER INVALID_SPECS'''.split())


def failure(name, exc):
    return dict(symbol=name, reason=str(exc) if str(exc) in ERRORS else 'INVALID_DATA', valid=False)


def explain(market, cutoff, features, choice, relaxed=False):
    # _features.reason describes V2. V3 uses H4 direction and _flexible instead.
    raw = features[0]
    states = raw['regime']
    side = DIRECTION.get(states['H4'], 0)
    row = dict(valid=True, h4=states['H4'], h1=states['H1'], m15=states['M15'],
               side=side, rr=raw['net_rr'], spread=raw['spread_points'], setup=None)
    if relaxed and states['H4'] in ('RANGING', 'UNCLEAR'):
        frames, _, _ = base._frames(market, cutoff)
        structure = describe(frames['H1'], 'H1')['structure']
        side = {'HH_HL': 1, 'LH_LL': -1}.get(structure, 0)
        row.update(side=side, h1Structure=structure)
    if choice:
        row.update(setup=choice[0]['setup'], reason='QUALIFIED')
    elif not side:
        row['reason'] = 'NO_H4_TREND'
    else:
        frames, _, _ = base._frames(market, cutoff)
        bars = frames['M15']
        setup = _flexible(frames, states, side)
        if setup:  # V3 uses unrounded proxy R/R; absence of a choice is authoritative.
            row.update(setup=setup, reason='LOW_NET_RR')
        elif describe(frames['H1'], 'H1')['structure'] != ('HH_HL' if side > 0 else 'LH_LL'):
            row['reason'] = 'H1_STRUCTURE'
        elif any(states[k] == 'VOLATILE' or DIRECTION.get(states[k]) == -side for k in ('H1', 'M15')):
            row['reason'] = 'FRAME_CONFLICT'
        elif side*(bars[-1].close-bars[-1].open) <= 0 or side*(bars[-1].close-bars[-5].close) <= 0:
            row['reason'] = 'M15_MOMENTUM'
        else:
            row['reason'] = 'WAIT_SETUP'
    return row


def diagnostics(markets, cutoff, failures, result, primary=v3.FIVE, *, relaxed=False):
    details = dict(failures)
    moves = {c: [] for c in base.CURRENCIES}
    candidates = {}
    for name, market in markets.items():
        try:
            features = base._features(market, cutoff)
            choice = v3.candidate(market, cutoff, features, relaxed)
        except InvalidData as exc:
            details[name] = failure(name, exc)
            continue
        d = details[name] = explain(market, cutoff, features, choice, relaxed)
        d['symbol'] = name
        if name[:6] in base.FX:
            moves[name[:3]].append(features[3])
            moves[name[3:6]].append(-features[3])
        if name in primary:
            d['reason'] = 'PRIMARY'
        elif choice:
            candidates[name] = choice
    strength = {c: {'bps': round(base.fsum(v)/len(v), 3) if v else None, 'pairs': len(v)} for c, v in moves.items()}
    ranked, series = [], {}
    for name, (raw, side, efficiency, returns) in candidates.items():
        row = dict(raw, symbol=name, side=side)
        v3.score(row, side, efficiency, strength, relaxed)
        details[name].update(score=row['score'], reason=row['reason'])
        if row['reason'] is None:
            ranked.append(row)
            series[name] = returns
    ranked.sort(key=lambda r: (-r['score'], r['symbol']))
    picked = base._shortlist(ranked, series)
    if picked != [r['symbol'] for r in result['rows']] or sum(d['valid'] for d in details.values()) != result['valid']:
        return []
    for row in ranked:
        details[row['symbol']]['reason'] = row['reason']
    # Only rejected extras with an actual flexible setup have a replay hypothesis.
    for name, d in details.items():
        if name in primary or not d.get('setup') or not d['valid'] or name in picked:
            continue
        market = markets[name]
        snap = market['snapshot']
        d.update(entry=snap['tick']['ask' if d['side'] == 1 else 'bid'],
                 fee=market['fee_points']*snap['specs']['point'])
    return [details[name] for name in v3.NAMES]


def observe(api, request, now=time.time):
    if not request['scan']:
        return v3.observe(api, request, now)
    quotes, markets, failures = {}, {}, {}
    for name in request['quotes']:
        try:
            quotes[name] = v3.quote(api, name, int(now()))
        except InvalidData:
            continue
    for name in v3.NAMES:
        try:
            markets[name] = v3.snapshot(api, name, int(now()))
        except InvalidData as exc:
            failures[name] = failure(name, exc)
    cutoff = int(now())
    result = dict(v3.rank(markets, cutoff), at=cutoff*1000, quotes=quotes)
    try:
        result['diagnostics'] = diagnostics(markets, cutoff, failures, result)
        json.dumps(result['diagnostics'], allow_nan=False)
    except Exception:
        # Optional explanation failure is not a scanner failure or permission to rerank.
        result.pop('diagnostics', None)
    return result


def main():
    if (sys.argv[1:] != ['--shadow-readonly'] or os.getenv('MT5_READONLY_ACCOUNT') != 'real'
            or os.getenv('MT5_ALLOWED_SYMBOLS') != ','.join(v3.NAMES) or os.getenv('MT5_TRADING_ENABLED') != '0'):
        raise InvalidData('READ_ONLY_REQUIRED')
    request = json.loads(sys.stdin.buffer.readline(4096))
    if (type(request['scan']) is not bool or not isinstance(request['quotes'], list)
            or len(request['quotes']) > 24 or not set(request['quotes']) <= set(v3.NAMES) - v3.FIVE
            or not (request['scan'] or request['quotes'])):
        raise InvalidData('INVALID_REQUEST')
    conn = v3._connection()
    try:
        api = conn.ensure()
        if not isinstance(api, v3.ReadOnlyMt5) or Path(api.terminal_info().path) != Path(os.environ['MT5_TERMINAL_PATH']).parent:
            raise InvalidData('TERMINAL_MISMATCH')
        result = observe(api, request)
        if not conn._healthy()[0] or conn.reconnects:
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
