"""Private one-shot Desk worker. LIMIT status is read-only. Not an MCP server."""
import json
import os
import re
import sys

from bridge_service import Mt5Service
from mt5_connection import Mt5Connection, _default_loader
from order_exec import LiveEntry, LiveLimit, LiveManagement, OrderRejectedError, TradingDisabledError
from limit_request import LimitPlan
from symbols import LEGACY_DESK_SYMBOLS, LIVE_DESK_SYMBOLS, SCANNER_DESK_SYMBOLS


def worker_symbols(raw, pin=None):
    if pin is not None:
        if raw == pin and pin in SCANNER_DESK_SYMBOLS:
            return (pin,)
        raise SystemExit('Invalid single-symbol Desk worker')
    # Already running four-symbol Desks launch a fresh worker for every request.
    for roster in (LEGACY_DESK_SYMBOLS, LIVE_DESK_SYMBOLS):
        if raw == ','.join(roster):
            return roster
    raise SystemExit('Not a live Desk worker')


def portfolio_worker_symbols(env, mode):
    from risk_engine import portfolio_mode, portfolio_roster, scanner_portfolio
    if not portfolio_mode() or mode not in (['--live-plan'], ['--live-manage']):
        raise SystemExit('Invalid portfolio worker')
    pin = env.get('DESK_TOP1_WORKER_SYMBOL')
    if scanner_portfolio():
        # Full book visibility is needed for risk; execution is still single-symbol.
        if pin not in portfolio_roster():
            raise SystemExit('Invalid portfolio target')
        return (pin,)
    if pin is not None:
        raise SystemExit('Unexpected scanner pin')
    return portfolio_roster()


def main():
    env = os.environ
    mode = sys.argv[1:]
    limit = mode in (['--limit-place'], ['--limit-cancel'], ['--limit-status'])
    if (limit and env.get('DESK_LIMIT_WORKER') != '1'):
        raise SystemExit('LIMIT worker disabled')
    inspecting = mode == ['--limit-status']
    if ((not limit and mode not in (['--live-entry'], ['--live-plan'], ['--live-manage']))
            or env.get('MT5_TRADING_ENABLED') != ('0' if inspecting else '1')
            or not re.fullmatch(r'Exness-MT5Real[0-9]+', env.get('MT5_SERVER', ''))
            or env.get('MT5_COSTS_CURRENCY') != 'VNC' or env.get('MT5_PASSWORD')):
        raise SystemExit('Not a live Desk worker')
    if env.get('MT5_DESK_PORTFOLIO'):
        roster = portfolio_worker_symbols(env, mode)
    else:
        roster = worker_symbols(env.get('MT5_ALLOWED_SYMBOLS'), env.get('DESK_TOP1_WORKER_SYMBOL'))
    args = json.loads(sys.stdin.readline(2048))
    if args.get('symbol') not in roster:
        raise SystemExit('Symbol outside active Desk profile')
    cycle = args.pop('cycle')
    if not re.fullmatch(r'[0-9a-f-]{36}', cycle):
        raise SystemExit('Invalid cycle')

    def authorize():
        print('READY', flush=True)
        return sys.stdin.readline(80).strip() == 'COMMIT ' + cycle

    module = _default_loader()
    conn = Mt5Connection(loader=lambda: module, live_entry=not inspecting, max_attempts=1)
    managing = mode == ['--live-manage']
    worker = (LiveLimit if limit else LiveManagement if managing else LiveEntry)(
        module, Mt5Service(conn), (env['MT5_LOGIN'], env['MT5_SERVER'], 'VNC'), authorize)
    try:
        if limit:
            ticket = None if mode == ['--limit-place'] else args.pop('ticket')
            if mode != ['--limit-place'] and (type(ticket) is not int or ticket <= 0):
                raise OrderRejectedError('invalid_ticket')
            deadline = args.pop('expires_ms')
            plan = LimitPlan(cycle=cycle, **args)
            result = worker.inspect(plan, ticket) if inspecting else worker.execute(plan, ticket, deadline)
            print('LIMIT', json.dumps(result, allow_nan=False), flush=True)
        elif managing:
            print('MANAGED', worker.manage(**args), flush=True)
        else:
            deal = worker.open(**args)
            if mode == ['--live-plan']:
                print('FILLED', json.dumps(dict(worker.fill, deal=deal), allow_nan=False), flush=True)
            else:
                print('CONFIRMED', deal, flush=True)
    except Exception as error:
        if worker.attempted:
            detail = str(error)
            suffix = detail.removeprefix('unconfirmed:') if detail.startswith('unconfirmed:') else ''
            print('UNCERTAIN' + (f' {suffix}' if re.fullmatch(r'[a-z0-9_]+', suffix) else ''), flush=True)
        else:
            reason = str(error) if isinstance(error, (OrderRejectedError, TradingDisabledError)) else 'preflight'
            print('REFUSED', reason, flush=True)
    finally:
        conn.shutdown()


if __name__ == '__main__':
    main()
