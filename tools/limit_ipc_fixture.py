"""Offline subprocess for limit-ipc.test.mjs. Only the terminal and clock are simulated."""
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch

sys.modules['MetaTrader5'] = None
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'mt5-bridge'))
import live_entry
from fake_mt5 import NOW_UTC
from test_live_limit import LimitFake
from test_service import seed_rates


def main():
    op, scenario = sys.argv[1:]
    if op not in ('--limit-place', '--limit-status', '--limit-cancel'):
        raise ValueError('unexpected worker mode')
    state = Path('fake-broker.json')
    mt = LimitFake()
    mt.account.trade_mode = 2
    mt.account.server = 'Exness-MT5Real000'
    mt.account.currency = 'VNC'
    mt.account.trade_allowed = mt.account.trade_expert = True
    mt.symbols['EURUSDc'] = NS(**{**vars(mt.symbols['EURUSD']), 'name': 'EURUSDc',
                                   'order_mode': 50, 'expiration_mode': 4})
    mt.ticks['EURUSDc'] = mt.ticks['EURUSD']
    seed_rates(mt, 'EURUSDc')
    os.environ.update(MT5_LOGIN=str(mt.account.login), MT5_SERVER=mt.account.server,
                      MT5_READONLY_ACCOUNT='real', MT5_TERMINAL_PATH='fake-terminal',
                      MT5_ALLOWED_SYMBOLS='EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc', MT5_COSTS_CURRENCY='VNC',
                      MT5_ESTIMATED_COSTS_PER_LOT_EURUSDC='7', MT5_PER_TRADE_RISK_PCT='0.01',
                      MT5_MAX_TOTAL_RISK_PCT='0.01')
    if state.exists():
        order = NS(**json.loads(state.read_text(encoding='utf-8')))
        mt.pending = (order,)
        if scenario == 'fill' and op == '--limit-status':
            order.state, order.position_id, order.volume_current = mt.ORDER_STATE_FILLED, 33, 0
            mt.history, mt.pending = mt.pending, ()
            common = dict(symbol=order.symbol, magic=order.magic, volume=order.volume_initial,
                          type=0 if order.type == mt.ORDER_TYPE_BUY_LIMIT else 1)
            mt.positions = [NS(**common, ticket=37, identifier=33, price_open=order.price, sl=order.sl, tp=order.tp)]
            mt.deals[33] = [NS(**common, ticket=41, position_id=33, order=order.ticket, entry=0, price=order.price)]
    send = mt.order_send

    def fake_send(request):
        result = send(request)
        if mt.pending:
            state.write_text(json.dumps(vars(mt.pending[0])), encoding='utf-8')
        else:
            state.unlink()
        if scenario == 'lost':
            raise TimeoutError('simulated lost receipt')
        return result

    mt.order_send = fake_send
    sys.argv = ['live_entry.py', op]
    clock = lambda: NOW_UTC
    connection, service = live_entry.Mt5Connection, live_entry.Mt5Service
    with patch.object(live_entry, '_default_loader', return_value=mt), \
         patch.object(live_entry, 'Mt5Connection', side_effect=lambda **kw: connection(clock=clock, **kw)), \
         patch.object(live_entry, 'Mt5Service', side_effect=lambda conn: service(conn, clock=clock)):
        live_entry.main()


if __name__ == '__main__':
    main()
