"""One-shot LIMIT integration tests; no real terminal module or credentials."""
import os
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

from fake_mt5 import NOW_UTC
from limit_request import LimitPlan
from order_exec import LiveLimit, OrderRejectedError, TradingDisabledError
from test_live_entry import REAL_ENV
from test_order_exec import TradingFakeMt5
from test_service import build, seed_rates


class LimitFake(TradingFakeMt5):
    TRADE_ACTION_PENDING, TRADE_ACTION_REMOVE = 5, 8
    ORDER_TYPE_BUY_LIMIT, ORDER_TYPE_SELL_LIMIT = 2, 3
    ORDER_STATE_PLACED, ORDER_STATE_CANCELED, ORDER_STATE_FILLED, ORDER_STATE_EXPIRED = 1, 2, 4, 6
    ORDER_TIME_SPECIFIED, TRADE_RETCODE_PLACED = 2, 10008
    DEAL_TYPE_BUY, DEAL_TYPE_SELL = 0, 1
    pending = history = ()

    def terminal_info(self):
        return NS(connected=True, trade_allowed=True, tradeapi_disabled=False)

    def orders_get(self):
        return self.pending

    def history_orders_get(self, ticket):
        return tuple(o for o in self.history if o.ticket == ticket)

    def order_check(self, request):
        return NS(retcode=0)

    def order_send(self, request):
        self.sent.append(request)
        if request['action'] == self.TRADE_ACTION_PENDING:
            self.pending = (NS(**request, ticket=7, price_open=request['price'], volume_initial=request['volume'],
                               volume_current=request['volume'], time_expiration=request['expiration'],
                               state=1, position_id=0),)
            return NS(retcode=self.TRADE_RETCODE_PLACED, order=7)
        if request['action'] != self.TRADE_ACTION_REMOVE or request['order'] != 7:
            raise AssertionError('unexpected request')
        self.pending[0].state = self.ORDER_STATE_CANCELED
        self.history, self.pending = self.pending, ()
        return NS(retcode=self.TRADE_RETCODE_DONE, order=0)


class LimitWorkerTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {**REAL_ENV, 'MT5_ALLOWED_SYMBOLS': 'EURUSDc'}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        mt = self.mt = LimitFake()
        mt.account.trade_mode = 2
        mt.account.trade_allowed = mt.account.trade_expert = True
        mt.symbols['EURUSDc'] = NS(**{**vars(mt.symbols['EURUSD']), 'name': 'EURUSDc',
                                       'order_mode': 50, 'expiration_mode': 4})
        mt.ticks['EURUSDc'] = mt.ticks['EURUSD']
        seed_rates(mt, 'EURUSDc')
        self.service = build(mt)
        self.pin = (str(mt.account.login), mt.account.server, mt.account.currency)
        self.deadline = NOW_UTC * 1000 + 20000
        self.plan = self.make_plan('buy')

    def make_plan(self, side):
        price, stop, target = (1.09992, 1.09792, 1.104) if side == 'buy' else (1.1002, 1.1022, 1.096)
        risk = self.service.position_size('EURUSDc', side, price, stop)
        self.assertTrue(risk['approved'], risk['reasons'])
        return LimitPlan('616b75b4-7bc3-484e-a53f-e99a678d24c7', 'EURUSDc', side, price, risk['volume'],
                         stop, target, NOW_UTC)

    def worker(self, authorize=lambda: True):
        return LiveLimit(self.mt, self.service, self.pin, authorize)

    def place(self):
        result = self.worker().execute(self.plan, None, self.deadline)
        self.assertEqual(result, {'state': 'PENDING', 'order': 7})
        self.assertEqual(self.mt.sent[-1]['expiration'], NOW_UTC + 3600)

    def test_ether_limit_place_inspect_cancel(self):
        symbol = 'ETHUSDc'
        os.environ.update(MT5_ALLOWED_SYMBOLS='EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc,ETHUSDc',
                          MT5_ESTIMATED_COSTS_PER_LOT_ETHUSDC='10')
        info = vars(self.mt.symbols['BTCUSD']) | dict(name=symbol, currency_base='ETH', currency_margin='ETH',
                                                     order_mode=50, expiration_mode=4)
        self.mt.symbols[symbol] = NS(**info)
        self.mt.ticks[symbol] = self.mt.make_tick(3000, 100, age_s=1, point=0.01)
        seed_rates(self.mt, symbol)
        risk = self.service.position_size(symbol, 'buy', 2990, 2940)
        self.assertTrue(risk['approved'], risk['reasons'])
        self.plan = LimitPlan(self.plan.cycle, symbol, 'buy', 2990, risk['volume'], 2940, 3090, NOW_UTC)
        self.place()
        self.assertEqual(self.worker().inspect(self.plan, 7)['state'], 'PENDING')
        self.assertEqual(self.worker().execute(self.plan, 7, self.deadline)['state'], 'CANCELED')
        self.assertEqual([r['symbol'] for r in self.mt.sent], [symbol, symbol])

    def test_limit_without_fixed_target_keeps_stop_and_reconciles(self):
        from dataclasses import replace
        self.plan = replace(self.plan, target=None)
        self.place()
        self.assertEqual(self.mt.sent[-1]['tp'], 0.0)
        self.assertEqual(self.mt.sent[-1]['sl'], self.plan.stop)
        self.assertEqual(self.worker().inspect(self.plan, 7)['state'], 'PENDING')
        self.assertEqual(self.worker().execute(self.plan, 7, self.deadline)['state'], 'CANCELED')

    def test_place_inspect_cancel(self):
        self.place()
        self.assertEqual(self.worker().inspect(self.plan, 7)['state'], 'PENDING')
        self.assertEqual(self.worker().execute(self.plan, 7, self.deadline)['state'], 'CANCELED')
        self.assertEqual([r['action'] for r in self.mt.sent], [5, 8])

    def test_sell_fill_handoff(self):
        self.plan = p = self.make_plan('sell')
        self.place()
        mt = self.mt
        self.assertEqual(mt.sent[0]['type'], mt.ORDER_TYPE_SELL_LIMIT)
        o = mt.pending[0]
        o.position_id, o.volume_current, o.state = 33, 0, mt.ORDER_STATE_FILLED
        mt.history, mt.pending = mt.pending, ()
        common = dict(symbol=p.symbol, magic=o.magic, volume=p.volume, type=1)
        mt.deals[33] = [NS(**common, ticket=41, position_id=33, order=7, entry=0, price=p.entry)]
        mt.positions = [NS(**common, ticket=37, identifier=33, price_open=p.entry, sl=p.stop, tp=p.target)]
        self.assertEqual(self.worker().inspect(p, 7)['fill'], dict(ticket=37,identifier=33,deal=41,price=p.entry))
        with self.assertRaises(OrderRejectedError):
            self.worker().execute(p, 7, self.deadline)
        self.assertEqual(len(mt.sent), 1)

    def test_revoked_or_risk_changed_before_commit(self):
        with self.assertRaises(TradingDisabledError):
            self.worker(lambda: False).execute(self.plan, None, self.deadline)
        def reduce_equity():
            self.mt.account.equity /= 2
            return True
        with self.assertRaises(OrderRejectedError):
            self.worker(reduce_equity).execute(self.plan, None, self.deadline)
        self.assertFalse(self.mt.sent)

    def test_cannot_replace_or_cancel_another_or_partial_order(self):
        self.place()
        for ticket in (None, 42):
            with self.assertRaises(OrderRejectedError):
                self.worker().execute(self.plan, ticket, self.deadline)
        def partial():
            self.mt.pending[0].volume_current /= 2
            return True
        with self.assertRaises(OrderRejectedError):
            self.worker(partial).execute(self.plan, 7, self.deadline)
        self.assertEqual(len(self.mt.sent), 1)

    def test_missing_receipt_locks_out_second_send(self):
        worker = self.worker()
        with patch.object(self.mt, 'history_orders_get', return_value=None):
            with self.assertRaises(OrderRejectedError):
                worker.execute(self.plan, None, self.deadline)
        self.assertTrue(worker.attempted)
        with self.assertRaises(OrderRejectedError):
            worker.execute(self.plan, None, self.deadline)
        self.assertEqual(len(self.mt.sent), 1)
