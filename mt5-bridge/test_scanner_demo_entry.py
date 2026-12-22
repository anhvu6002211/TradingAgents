"""No terminal. Exercise the real risk calculation and single-submit guards on a fake DEMO."""
import os
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import test_live_entry as fixtures
from test_service import build, seed_rates
from scanner_demo_entry import validate
from order_exec import LiveEntry, ScannerDemoEntry, TradingDisabledError, OrderRejectedError


class ScannerDemoTests(unittest.TestCase):
    def setUp(self):
        f = fixtures.LiveEntryTests()
        f.setUp()
        self.addCleanup(f.doCleanups)
        self.f = f
        self.symbol = 'AUDUSDc'
        os.environ.update(MT5_READONLY_ACCOUNT='demo', MT5_ALLOWED_SYMBOLS=self.symbol,
                          MT5_TERMINAL_PATH='fixture/terminal64.exe')
        f.fake.account.trade_mode = 0
        f.fake.symbols[self.symbol] = NS(**{**vars(f.fake.symbols['EURUSD']), 'name': self.symbol, 'currency_base': 'AUD'})
        f.fake.ticks[self.symbol] = f.tick
        seed_rates(f.fake, self.symbol)
        self.service = build(f.fake)
        self.entry = ScannerDemoEntry(f.fake, self.service, f.pin, f.authorize)
        self.order = dict(f.params, symbol=self.symbol)

    def test_confirm_one_and_never_repeat(self):
        self.assertEqual(self.entry.open(**self.order), 12345)
        with self.assertRaises(OrderRejectedError):
            self.entry.open(**self.order)
        self.assertEqual(len(self.f.fake.sent), 1)
        self.assertEqual(self.f.fake.sent[0]['symbol'], self.symbol)
        self.assertEqual(self.f.fake.sent[0]['sl'], self.order['stop_loss'])
        self.assertEqual(self.f.fake.sent[0]['tp'], self.order['take_profit'])

    def test_real_worker_still_refuses_demo_and_demo_refuses_real(self):
        f = self.f
        with self.assertRaises(TradingDisabledError):
            LiveEntry(f.fake, self.service, f.pin, f.authorize).open(**self.order)
        for mode in [2, 1, False, None]:
            f.fake.account.trade_mode = mode
            with self.assertRaises(TradingDisabledError):
                self.entry._ready(f.expires_ms)
        self.assertEqual(f.fake.sent, [])

    def test_switch_after_authorization(self):
        def switch():
            self.f.fake.account.trade_mode = 2
            return True
        self.f.authorize.side_effect = switch
        with self.assertRaises(TradingDisabledError):
            self.entry.open(**self.order)
        self.assertEqual(self.f.fake.sent, [])

    def test_unknown_exposure_pending_or_primary(self):
        for pending in [None, (object(),)]:
            self.f.fake.orders_get.return_value = pending
            with self.assertRaises(OrderRejectedError):
                self.entry.open(**self.order)
        self.f.fake.orders_get.return_value = ()
        for symbol in ['EURUSDc', 'USDXXXc', 'AUDUSD']:
            with self.assertRaises(OrderRejectedError):
                self.entry.open(**dict(self.order, symbol=symbol))
        with patch.object(self.f.fake, 'positions_get', return_value=(object(),)):
            with self.assertRaises(OrderRejectedError):
                self.entry.open(**self.order)
        self.assertEqual(self.f.fake.sent, [])

    def test_bad_risk_or_no_consent(self):
        with self.assertRaises(OrderRejectedError):
            self.entry.open(**dict(self.order, volume=10))
        self.f.authorize.return_value = False
        with self.assertRaises(TradingDisabledError):
            self.entry.open(**self.order)
        self.assertEqual(self.f.fake.sent, [])

    def test_worker_profile_and_strict_order(self):
        order = dict(self.order, cycle='a' * 36)
        with self.assertRaises(ValueError):
            validate(os.environ, order)
        os.environ.update(MT5_TRADING_ENABLED='1', DESK_DEMO_MARKET_WORKER='1')
        validate(os.environ, order)
        for delta in [dict(MT5_READONLY_ACCOUNT='real'), dict(MT5_TRADING_ENABLED='0'),
                      dict(DESK_DEMO_MARKET_WORKER='0'), dict(MT5_SERVER='Broker-Real'),
                      dict(MT5_LOGIN=''), dict(MT5_SERVER=''), dict(MT5_ALLOWED_SYMBOLS='EURUSDc')]:
            with self.assertRaises(ValueError):
                validate(dict(os.environ, **delta), order)
        with self.assertRaises(ValueError):
            validate(os.environ, dict(order, order_type='LIMIT'))
