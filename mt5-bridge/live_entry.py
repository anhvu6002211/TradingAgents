"""Private stdin/stdout handshake, one market entry only. Not an MCP server."""
import json
import os
import re
import sys

from bridge_service import Mt5Service
from mt5_connection import Mt5Connection, _default_loader
from order_exec import LiveEntry, LiveManagement, OrderRejectedError, TradingDisabledError


def main():
    env = os.environ
    mode = sys.argv[1:]
    if (mode not in (['--live-entry'], ['--live-plan'], ['--live-manage']) or env.get('MT5_TRADING_ENABLED') != '1'
            or not re.fullmatch(r'Exness-MT5Real[0-9]+', env.get('MT5_SERVER', ''))
            or env.get('MT5_COSTS_CURRENCY') != 'VNC' or env.get('MT5_PASSWORD')
            or env.get('MT5_ALLOWED_SYMBOLS') != 'EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc'):
        raise SystemExit('Not a live Desk worker')
    args = json.loads(sys.stdin.readline(2048))
    cycle = args.pop('cycle')
    if not re.fullmatch(r'[0-9a-f-]{36}', cycle):
        raise SystemExit('Invalid cycle')

    def authorize():
        print('READY', flush=True)
        return sys.stdin.readline(80).strip() == 'COMMIT ' + cycle

    module = _default_loader()
    conn = Mt5Connection(loader=lambda: module, live_entry=True, max_attempts=1)
    managing = mode == ['--live-manage']
    worker = (LiveManagement if managing else LiveEntry)(
        module, Mt5Service(conn), (env['MT5_LOGIN'], env['MT5_SERVER'], 'VNC'), authorize)
    try:
        if managing:
            print('MANAGED', worker.manage(**args), flush=True)
        else:
            deal = worker.open(**args)
            if mode == ['--live-plan']:
                print('FILLED', json.dumps(dict(worker.fill, deal=deal), allow_nan=False), flush=True)
            else:
                print('CONFIRMED', deal, flush=True)
    except Exception as error:
        if worker.attempted:
            print('UNCERTAIN', flush=True)
        else:
            reason = str(error) if isinstance(error, (OrderRejectedError, TradingDisabledError)) else 'preflight'
            print('REFUSED', reason, flush=True)
    finally:
        conn.shutdown()


if __name__ == '__main__':
    main()
