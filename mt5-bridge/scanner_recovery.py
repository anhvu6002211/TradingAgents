"""V3.1.1 REAL Shadow only. One bounded refresh pass, never a second selection."""
import json
import logging
import os
from pathlib import Path
import sys
import time

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import scanner_intelligence as intel
import scanner_shadow as v3
from market_analysis.quality import InvalidData, PERIODS, timestamp


FOCUSED_PRIMARY = frozenset({'EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc'})


def ages(market, cutoff):
    """Elapsed seconds since the last CLOSED candle, not its opening time."""
    result = {}
    for tf, period in PERIODS.items():
        rows = market['snapshot']['timeframes'][tf]['rows']
        if rows:
            result[tf] = int(cutoff - timestamp(rows[-1][0]) - period)
    return result


def expired(market, cutoff):
    return any(age >= PERIODS[tf] for tf, age in ages(market, cutoff).items())


def observe(api, request, now=time.time, wait=time.sleep, clock=time.monotonic):
    if not request['scan']:
        return v3.observe(api, request, now)
    # The parent allows 20s including Python startup, validation and serialization.
    deadline = clock() + 12
    quotes, markets, failures = {}, {}, {}
    for name in request['quotes']:
        try:
            quotes[name] = v3.quote(api, name, int(now()))
        except InvalidData:
            continue

    relaxed = request.get('relaxed') is True and request.get('focused') is True

    def collect(name):
        if relaxed and name in ('ETHUSDc', 'XAGUSDc'):
            failures[name] = dict(symbol=name, reason='OUTSIDE_ROSTER', valid=False)
            return
        try:
            markets[name] = v3.snapshot(api, name, int(now()))
            # Replace only the historical commission proxy. Bid/ask and spread caps stay intact.
            if request.get('focused') is True and request.get('zeroCommission') is True:
                markets[name]['fee_points'] = 0
        except InvalidData as exc:
            markets.pop(name, None)
            failures[name] = intel.failure(name, exc)

    for name in v3.NAMES:
        collect(name)
    first = int(now())
    # Complete the full roster before retrying so the terminal can catch up in
    # parallel. Do not retry spread, tick or other validation failures.
    pending = []
    for name, market in markets.items():
        if expired(market, first):
            try:
                intel.base._features(market, first)
            except InvalidData as exc:
                if str(exc) == 'STALE_BARS':
                    pending.append(name)
    retried = set()
    if pending and clock() + 0.4 < deadline:
        wait(0.4)
        for name in pending:
            if clock() >= deadline:
                break
            retried.add(name)
            collect(name)  # replace the whole snapshot; never splice old and new bars
    cutoff = int(now())
    primary = FOCUSED_PRIMARY if request.get('focused') is True else v3.FIVE
    result = dict(v3.rank(markets, cutoff, primary, relaxed=relaxed), at=cutoff*1000, quotes=quotes)
    try:
        details = intel.diagnostics(markets, cutoff, failures, result, primary, relaxed=relaxed)
        for d in details:
            name = d['symbol']
            d['retry'] = name in retried
            if name in markets:
                d['ages'] = ages(markets[name], cutoff)
        json.dumps(details, allow_nan=False)
        result['diagnostics'] = details
    except Exception:
        # Do not let optional display data change or repeat a selection.
        pass
    return result


def main():
    if (sys.argv[1:] != ['--shadow-readonly'] or os.getenv('MT5_READONLY_ACCOUNT') != 'real'
            or os.getenv('MT5_ALLOWED_SYMBOLS') != ','.join(v3.NAMES) or os.getenv('MT5_TRADING_ENABLED') != '0'):
        raise InvalidData('READ_ONLY_REQUIRED')
    request = json.loads(sys.stdin.buffer.readline(4096))
    primary = FOCUSED_PRIMARY if request.get('focused') is True else v3.FIVE
    if (type(request['scan']) is not bool or not isinstance(request['quotes'], list)
            or len(request['quotes']) > len(v3.NAMES) - len(primary) or not set(request['quotes']) <= set(v3.NAMES) - primary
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
