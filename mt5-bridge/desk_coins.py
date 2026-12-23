"""One read-only inventory. Never select symbols or edit the Desk roster."""
import json
import logging
import os
from pathlib import Path
import re
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from readonly_guard import ReadOnlyMt5
from scanner_history import _connection
from symbols import SCANNER_DESK_SYMBOLS


def inventory(api):
    rows = api.symbols_get()
    if rows is None:
        raise ValueError('catalog unavailable')
    names = set()
    for row in rows:
        name = getattr(row, 'name', '')
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9._#-]{3,32}', name):
            continue
        group = str(getattr(row, 'path', '')).replace('/', '\\').rpartition('\\')[0].lower()
        base = str(getattr(row, 'currency_base', '')).upper()
        if ('crypto' in group or 'digital asset' in group or base in {'BTC', 'ETH', 'XBT'}
                or name in ('BTCUSDc', 'ETHUSDc')):
            if not getattr(row, 'custom', False) and getattr(row, 'trade_mode', 0) != 0:
                names.add(name)
    return sorted(names)


def main():
    if (sys.argv[1:] != ['--catalog-readonly'] or os.getenv('MT5_READONLY_ACCOUNT') != 'real'
            or os.getenv('MT5_TRADING_ENABLED') != '0'
            or os.getenv('MT5_ALLOWED_SYMBOLS') != ','.join(SCANNER_DESK_SYMBOLS)):
        raise ValueError('read-only profile required')
    conn = _connection()
    try:
        api = conn.ensure()
        if not isinstance(api, ReadOnlyMt5) or Path(api.terminal_info().path) != Path(os.environ['MT5_TERMINAL_PATH']).parent:
            raise ValueError('terminal mismatch')
        names = inventory(api)
        if not conn._healthy()[0] or conn.reconnects:
            raise ValueError('connection changed')
    finally:
        conn.shutdown()
    print(json.dumps(names))


if __name__ == '__main__':
    logging.disable(logging.CRITICAL)
    try:
        main()
    except Exception:
        sys.exit(2)
