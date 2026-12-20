"""Synthetic, stdlib-only bridge for the cross-language Desk regression test."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
# No environment-dependent account, broker, pricing, or terminal configuration.
os.environ.clear()
os.environ.update(MT5_ALLOWED_SYMBOLS='EURUSDc', MT5_ESTIMATED_COSTS_PER_LOT='7',
                  MT5_COSTS_CURRENCY='USD', MT5_TRADING_ENABLED='0')
sys.modules['MetaTrader5'] = None

from bridge_service import Mt5Service
from fake_mt5 import FakeMt5, eurusd_info, last_open, make_rates
from mt5_connection import Mt5Connection

SYMBOL = 'EURUSDc'
NOW = 1736330430  # 2025-01-08 10:00:30 UTC


def fixture():
    fake = FakeMt5(NOW)
    fake.symbols[SYMBOL] = eurusd_info(name=SYMBOL)
    fake.ticks[SYMBOL] = fake.ticks['EURUSD']
    for tf, period in [(fake.TIMEFRAME_H4, 14400), (fake.TIMEFRAME_H1, 3600), (fake.TIMEFRAME_M15, 900)]:
        rows = make_rates(last_closed_open_utc=last_open(NOW, period), timeframe_s=period,
                          count=120, start_price=1.0879)
        for row in rows:
            for field in ('open', 'high', 'low', 'close'):
                row[field] = round(row[field], 5)
        fake.rates[SYMBOL, tf] = rows
    conn = Mt5Connection(loader=lambda: fake, terminal_path='', clock=lambda: NOW,
                         sleep=lambda _: None, max_attempts=1)
    service = Mt5Service(conn, clock=lambda: NOW)
    data = dict(now=NOW * 1000, poll=service.poll_state([SYMBOL]),
                snapshot=service.market_snapshot(SYMBOL), context=service.desk_context(SYMBOL))
    # Separate calls: the Challenger's proof cannot substitute for independent sizing.
    for side, entry, stop in [('buy', 1.10012, 1.09812), ('sell', 1.1, 1.102)]:
        data[side] = [service.position_size(SYMBOL, side, entry, stop) for _ in range(2)]
    fake.account.margin_free = 0
    data['refused'] = service.position_size(SYMBOL, 'buy', 1.10012, 1.09812)
    if fake.forbidden_calls:
        raise RuntimeError('Unexpected trading operation')
    return data


if __name__ == '__main__':
    print(json.dumps(fixture(), allow_nan=False))
