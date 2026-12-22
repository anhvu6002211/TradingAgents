"""Private one-shot market entry for the DEMO Top 1 profile. Not an MCP tool."""
import json
import os
from pathlib import Path
import re
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from bridge_service import Mt5Service
from mt5_connection import Mt5Connection, _default_loader
from order_exec import ScannerDemoEntry
from scanner_hourly import FIVE, NAMES


def validate(env, order):
    if (env.get('MT5_READONLY_ACCOUNT') != 'demo' or env.get('MT5_TRADING_ENABLED') != '1'
            or env.get('DESK_DEMO_MARKET_WORKER') != '1' or 'real' in env.get('MT5_SERVER', '').lower()
            or env.get('MT5_PASSWORD') or not env.get('MT5_LOGIN', '').isdecimal()
            or not env.get('MT5_TERMINAL_PATH') or not env.get('MT5_SERVER', '').strip()
            or not re.fullmatch('[A-Z]{3}', env.get('MT5_COSTS_CURRENCY', ''))
            or order.get('symbol') not in NAMES or order['symbol'] in FIVE
            or env.get('MT5_ALLOWED_SYMBOLS') != order['symbol']
            or set(order) != {'cycle', 'symbol', 'side', 'volume', 'entry_price', 'stop_loss', 'take_profit', 'expires_ms'}
            or not re.fullmatch('[a-f0-9-]{36}', order['cycle'])):
        raise ValueError('demo_profile_required')


def main():
    if sys.argv[1:] != ['--scanner-demo-market']:
        raise SystemExit(2)
    env = os.environ
    order = json.loads(sys.stdin.readline(2048))
    validate(env, order)
    cycle = order.pop('cycle')

    def authorize():
        print('DEMO_READY', flush=True)
        return sys.stdin.readline(80).strip() == 'DEMO_COMMIT ' + cycle

    module = _default_loader()
    conn = Mt5Connection(loader=lambda: module, max_attempts=1)
    pin = (env['MT5_LOGIN'], env['MT5_SERVER'], env['MT5_COSTS_CURRENCY'])
    worker = ScannerDemoEntry(module, Mt5Service(conn), pin, authorize)
    try:
        if Path(conn.ensure().terminal_info().path) != Path(env['MT5_TERMINAL_PATH']).parent:
            raise ValueError('terminal_mismatch')
        deal = worker.open(**order)
        print('DEMO_CONFIRMED', deal, flush=True)
    except Exception:
        print('DEMO_UNCERTAIN' if worker.attempted else 'DEMO_REFUSED', flush=True)
    finally:
        conn.shutdown()


if __name__ == '__main__':
    main()
