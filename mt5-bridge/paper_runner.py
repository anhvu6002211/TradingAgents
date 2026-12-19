"""Standalone paper scanner. Read-only MT5 service; simulated fills exist only in the journal."""
from __future__ import annotations

import json
import math
import os
import sys
import time
from contextlib import contextmanager
from pathlib import Path

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from bridge_service import Mt5Service
from market_analysis import KINDS
from market_analysis.quality import timestamp, utc
from mt5_connection import Mt5Connection

SYMBOLS = ('EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc')
POLL_SECONDS = 5
R_MULTIPLE = 1.5


def configure_paper():
    """Set only in this Python process. No automatic sign-in or inherited trading permission."""
    os.environ['MT5_TRADING_ENABLED'] = '0'
    os.environ.pop('MT5_PASSWORD', None)
    os.environ.pop('MT5_INTEGRATION', None)
    os.environ['MT5_ALLOWED_SYMBOLS'] = ','.join(SYMBOLS)
    os.environ['MT5_COSTS_CURRENCY'] = 'USC'
    os.environ.pop('MT5_ESTIMATED_COSTS_PER_LOT', None)
    for symbol in SYMBOLS:
        os.environ['MT5_ESTIMATED_COSTS_PER_LOT_' + symbol.upper()] = '0'


@contextmanager
def exclusive(root):
    """OS releases this lock even when the console is killed."""
    root.mkdir(exist_ok=True, parents=True)
    with (root / 'scanner.lock').open('a+b') as lock:
        lock.seek(0)
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def positive(value):
    return type(value) in (float, int) and math.isfinite(value) and value > 0


def quote(tick, now):
    bid, ask = tick['bid'], tick['ask']
    observed = timestamp(tick['time_utc'])
    if (tick.get('fresh') is not True or not positive(bid) or not positive(ask)
            or ask < bid or not 0 <= now - observed <= 30):
        raise ValueError('INVALID_QUOTE')
    return bid, ask, observed


def exit_hit(position, bid, ask):
    long = position['side'] == 'LONG'
    price = bid if long else ask
    if (price <= position['stop'] if long else price >= position['stop']):
        return 'STOP', price
    if (price >= position['target'] if long else price <= position['target']):
        return 'TARGET_1.5R', price
    return None


class PaperScanner:
    def __init__(self, service: Mt5Service, events: Path):
        self.service = service
        self.events = events
        self.position = None
        self.consumed = {}
        self.last = {}  # never restore pre-disconnect quotes
        self.status = {}
        if events.exists():
            with events.open(encoding='utf-8') as stream:
                for line in stream:
                    if not line.endswith('\n'):
                        raise ValueError('Incomplete journal')
                    self.apply(json.loads(line))

    def apply(self, event):
        symbol, kind = event['symbol'], event['type']
        if symbol not in SYMBOLS or event.get('mode') != 'PAPER':
            raise ValueError('Unexpected paper journal')
        if kind in ('PAPER_OPEN', 'INVALIDATED'):
            self.consumed[symbol] = timestamp(event['bar'])
        if kind == 'PAPER_OPEN':
            if (self.position is not None or event['side'] not in ('LONG', 'SHORT')
                    or not all(positive(event[k]) for k in ('entry', 'stop', 'target', 'volume'))):
                raise ValueError('Invalid open position')
            self.position = event
        elif kind == 'PAPER_CLOSE':
            if not self.position or self.position['symbol'] != symbol or self.position['bar'] != event['bar']:
                raise ValueError('Unmatched close')
            self.position = None
        elif kind not in ('INVALIDATED', 'BLOCKED', 'DATA_HOLD', 'WATCHLIST', 'HOLD'):
            raise ValueError('Unknown event')

    def record(self, symbol, kind, **fields):
        event = dict(mode='PAPER', symbol=symbol, type=kind, **fields)
        if self.status.get(symbol) == event:
            return
        self.status[symbol] = event
        row = dict(at=utc(self.service.clock()), **event)
        line = json.dumps(row, allow_nan=False, separators=(',', ':'))
        with self.events.open('a', encoding='utf-8') as stream:
            stream.write(line + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        self.apply(row)
        print(line, flush=True)

    def scan_once(self):
        if self.position:
            # Never suppress a protective exit because the spread widened or analysis is unavailable.
            symbol = self.position['symbol']
            try:
                bid, ask, observed = quote(self.service.tick(symbol), self.service.clock())
                if observed < timestamp(self.position['tick']):
                    raise ValueError('Quote precedes entry')
                hit = exit_hit(self.position, bid, ask)
            except (RuntimeError, ValueError, TypeError, KeyError, ArithmeticError, OSError):
                self.record(symbol, 'DATA_HOLD', reason='EXIT_QUOTE_UNAVAILABLE')
                return
            if hit:
                reason, price = hit
                p = self.position
                result = (price - p['entry']) / abs(p['entry'] - p['stop'])
                self.record(symbol, 'PAPER_CLOSE', bar=p['bar'], reason=reason, price=price,
                            result_r=round(result if p['side'] == 'LONG' else -result, 4))
            return
        for symbol in SYMBOLS:
            try:
                kind, details = self.observe(symbol)
            except (RuntimeError, ValueError, TypeError, KeyError, ArithmeticError, OSError) as exc:
                self.last.pop(symbol, None)
                kind, details = 'DATA_HOLD', {'reason': type(exc).__name__}
            self.record(symbol, kind, **details)
            if self.position:
                self.last.clear()
                return

    def observe(self, symbol):
        previous = self.last.pop(symbol, None)
        context = self.service.desk_context(symbol)
        if context.get('status') != 'OK' or context.get('symbol') != symbol:
            return 'DATA_HOLD', {'reason': context.get('reason', 'UNAVAILABLE')}
        tick = self.service.tick(symbol)
        now = self.service.clock()
        bid, ask, observed = quote(tick, now)
        bar = context['regime']['M15']['as_of_utc']
        start = timestamp(bar)
        expires = min(timestamp(context['expires_utc']), start + 900)
        if not (start <= observed <= now < expires and 0 <= now - timestamp(context['as_of_utc']) <= 30):
            return 'DATA_HOLD', {'reason': 'STALE_CONTEXT'}
        if start <= self.consumed.get(symbol, 0):
            return 'HOLD', {'bar': bar, 'reason': 'BAR_ALREADY_USED'}
        if context['m15_profile']['status'] != 'OK' or context['quality']['gaps']['M15']:
            return 'DATA_HOLD', {'bar': bar, 'reason': 'M15_PROFILE_OR_GAP'}
        if not context['watchlist']:
            return 'HOLD', {'bar': bar, 'reason': 'NO_SETUP'}
        # All matching patterns on this M15 bar share the same extremes and direction.
        watch = context['watchlist'][0]
        side, trigger, invalid, stop = (watch[k] for k in ('side', 'trigger', 'invalidation', 'stop'))
        long = side == 'LONG'
        if (watch['status'] != 'WATCHLIST' or watch['as_of_utc'] != bar or watch['kind'] not in KINDS
                or side not in ('LONG', 'SHORT') or not all(map(positive, (trigger, invalid, stop)))
                or not (stop < invalid < trigger if long else stop > invalid > trigger)):
            return 'DATA_HOLD', {'reason': 'INVALID_WATCH'}
        info = dict(bar=bar, setup=watch['kind'], side=side, trigger=trigger)
        if (bid <= invalid if long else bid >= invalid):
            return 'INVALIDATED', info
        self.last[symbol] = (info, bid, now, observed)
        if (not previous or previous[0] != info or not 0 <= now - previous[2] <= 3 * POLL_SECONDS
                or observed < previous[3] or not (previous[1] < trigger <= bid if long else previous[1] > trigger >= bid)):
            return 'WATCHLIST', info
        entry = ask if long else bid
        risk = self.service.position_size(symbol, 'buy' if long else 'sell', entry, stop)
        if risk.get('decision') != 'RISK_APPROVED' or risk.get('approved') is not True:
            failed = [c['check'] for c in risk.get('checks', []) if c.get('passed') is False]
            return 'BLOCKED', dict(info, reason=failed or ['RISK_HOLD'])
        checked = self.service.clock()
        updated_bid, _, updated = quote(risk['tick'], checked)
        amount = risk['sizing']['estimated_risk']
        if (risk['account_currency'] != 'USC' or not positive(risk['volume']) or not positive(amount)
                or not all(positive(risk[k]) for k in ('equity', 'balance'))
                or amount > 0.01 * min(risk['equity'], risk['balance']) + 1e-8):
            return 'BLOCKED', dict(info, reason='INVALID_SIZING')
        if (not now <= checked < expires or updated < observed
                or (updated_bid < trigger if long else updated_bid > trigger)):
            return 'DATA_HOLD', dict(info, reason='TRIGGER_OR_CONTEXT_EXPIRED')
        target = entry + R_MULTIPLE * (entry - stop)
        if not positive(target):
            return 'BLOCKED', dict(info, reason='INVALID_TARGET')
        return 'PAPER_OPEN', dict(info, entry=entry, stop=stop, target=target, volume=risk['volume'], tick=tick['time_utc'])


def main():
    configure_paper()
    root = Path(__file__).resolve().parents[1] / '.forex-desk' / 'paper'
    connection = Mt5Connection()
    try:
        with exclusive(root):
            service = Mt5Service(connection)
            scanner = PaperScanner(service, root / 'events.jsonl')
            print('PAPER only | M15 | 5s | no AI or orders |', root)
            if scanner.position:
                print('Resuming PAPER', scanner.position['symbol'], scanner.position['side'])
            blocked = False
            while True:
                try:
                    ready = service.account_snapshot()['currency'] == 'USC'
                except (RuntimeError, ValueError, OSError, TypeError, KeyError):
                    ready = False
                if ready:
                    if blocked:
                        print('PAPER: feed restored')
                    scanner.scan_once()
                else:
                    scanner.last.clear()
                    if not blocked:
                        print('BLOCKED: waiting for a connected USC terminal')
                blocked = not ready
                time.sleep(POLL_SECONDS)
    except KeyboardInterrupt:
        print('PAPER stopped.')
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print('PAPER stopped: check duplicate process or journal integrity:', type(exc).__name__, file=sys.stderr)
        return 1
    finally:
        connection.shutdown()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
