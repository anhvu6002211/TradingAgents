"""Private stdin/stdout fixture for deepseek-limits.test.mjs. No broker transport."""
import json
import os
import sys
from copy import copy
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'mt5-bridge'))
sys.modules['MetaTrader5'] = None  # Fail even if a future change tries the default loader.
from bridge_service import Mt5Service
from fake_mt5 import FakeMt5, NOW_UTC, make_rates
from mt5_connection import Mt5Connection

PRICES = {'EURUSDc': (1.1, 0.0001), 'GBPUSDc': (1.27, 0.0001),
          'XAUUSDc': (4000, 0.1), 'BTCUSDc': (90000, 1)}
# Synthetic broker week: UTC+2, Friday close and Monday open at server midnight.
OPEN = int(datetime(2026, 12, 20, 22, tzinfo=timezone.utc).timestamp())
CLOCKS = {'weekday': NOW_UTC, 'first_tick': OPEN + 30, 'after_h1': OPEN + 3630, 'after_h4': OPEN + 14430}


def seed(fake, symbol, weekend):
    info = copy(fake.symbols[symbol[:-1]])
    fake.symbols[symbol] = info
    info.name = symbol
    base, step = PRICES[symbol]
    for tf, seconds in ((fake.TIMEFRAME_H4, 14400), (fake.TIMEFRAME_H1, 3600), (fake.TIMEFRAME_M15, 900)):
        offset = fake.offset if weekend else 0
        forming = (fake.now_utc + offset) // seconds * seconds - offset
        bars = make_rates(last_closed_open_utc=forming-seconds, timeframe_s=seconds, count=120)
        stamp = forming + fake.offset
        for i, bar in enumerate(reversed(bars)):
            if weekend:
                while datetime.fromtimestamp(stamp, timezone.utc).weekday() >= 5:
                    stamp -= seconds
            price = base - i * step
            if weekend and stamp < OPEN + fake.offset:
                price -= 0.003  # additional 30-pip opening gap
            bar.update(time=stamp, open=price, high=price + 5*step, low=price - 5*step,
                       close=price + step, spread=info.spread)
            stamp -= seconds
        fake.rates[(symbol, tf)] = bars


def dispatch(service, name, args, symbols):
    if name == 'mt5_poll_state' and args['symbols'] == symbols:
        return service.poll_state(symbols)
    if name == 'mt5_get_open_positions':
        return service.open_positions()
    symbol = args.get('symbol')
    if symbol not in symbols:
        raise ValueError('unexpected symbol')
    if name == 'mt5_get_market_context':
        return service.desk_context(symbol)
    if name == 'mt5_get_market_snapshot':
        return service.market_snapshot(symbol)
    if name == 'mt5_calculate_position_size':
        return service.position_size(symbol, args['side'], args['entry_price'], args['stop_loss_price'])
    raise ValueError('unexpected test tool')


def main():
    selected = sys.argv[1] if len(sys.argv) > 1 else 'BTCUSDc'
    scenario = sys.argv[2] if len(sys.argv) > 2 else 'weekday'
    symbols = list(PRICES) if selected == 'all' else [selected]
    if not set(symbols) <= PRICES.keys() or (scenario != 'weekday' and selected not in ('EURUSDc', 'GBPUSDc')):
        raise ValueError('unsupported fixture')
    os.environ.clear()
    os.environ.update({
        'MT5_ALLOWED_SYMBOLS': ','.join(symbols), 'MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC': '250',
        'MT5_ESTIMATED_COSTS_PER_LOT': '7', 'MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDC': '10',
        'MT5_ESTIMATED_COSTS_PER_LOT_XAUUSDC': '7', 'MT5_COSTS_CURRENCY': 'USD',
        'MT5_PER_TRADE_RISK_PCT': '0.01', 'MT5_MAX_TOTAL_RISK_PCT': '0.01',
    })
    now = CLOCKS[scenario]
    fake = FakeMt5(now)
    for symbol in symbols:
        seed(fake, symbol, scenario != 'weekday')
    conn = Mt5Connection(loader=lambda: fake, terminal_path='', clock=lambda: now,
                         sleep=lambda _s: None, max_attempts=1)
    service = Mt5Service(conn, clock=lambda: now)
    print(json.dumps({'now': now * 1000, 'currency': fake.account.currency}), flush=True)
    for line in sys.stdin:
        request = json.loads(line)
        for symbol in symbols:
            quote = request['quotes'][symbol] if selected == 'all' else request
            info = fake.symbols[symbol]
            fake.ticks[symbol] = fake.make_tick(quote['bid'], quote.get('spread_points', info.spread),
                                                age_s=1, point=info.point)
        fake.account.equity = fake.account.margin_free = request['equity']
        result = dispatch(service, request['name'], request['args'], symbols)
        if fake.forbidden_calls:
            raise RuntimeError('forbidden FakeMt5 operation')
        print(json.dumps(result, allow_nan=False), flush=True)


if __name__ == '__main__':
    main()
