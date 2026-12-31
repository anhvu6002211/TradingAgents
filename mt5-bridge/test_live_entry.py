"""Offline unit tests for LiveEntry.open using the fake MT5 module and the real Risk Engine."""
import os
import unittest
from types import SimpleNamespace as NS
from unittest import mock

from test_order_exec import FakeResult, TradingFakeMt5
from test_service import ENV, build, seed_rates

from fake_mt5 import NOW_UTC
from order_exec import DESK_MAGIC, LiveEntry, OrderRejectedError, TradingDisabledError

REAL_ENV = {
    **ENV,
    "MT5_READONLY_ACCOUNT": "real",
    "MT5_LOGIN": "123456",
    "MT5_SERVER": "TestBroker-Demo",
    "MT5_TRADING_ENABLED": "0",
}


class LiveEntryTests(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ, REAL_ENV, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.fake = TradingFakeMt5()
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_DONE)
        self.fake.account.trade_mode = 2
        self.fake.account.trade_allowed = True
        self.fake.account.trade_expert = True
        self.fake.account.server = "TestBroker-Demo"
        self.fake.account.currency = "USD"
        self.terminal = NS(connected=True, trade_allowed=True, tradeapi_disabled=False,
                           company="MetaQuotes Ltd.", name="MetaTrader 5", build=5000, ping_last=25_000)
        self.fake.terminal_info = mock.Mock(side_effect=lambda: self.terminal)
        self.fake.orders_get = mock.Mock(return_value=())
        self.fake.order_check = mock.Mock(return_value=NS(retcode=0))
        seed_rates(self.fake, "EURUSD")

        # EURUSD symbol supports FOK (filling_mode bit 1).
        info = self.fake.symbols["EURUSD"]
        self.fake.symbols["EURUSD"] = NS(**{**vars(info), "filling_mode": 1})

        # Fake order_send that can expose the resulting position as a visible fill.
        self.visible = True
        self.fill_mutation = {}
        original_send = self.fake.order_send

        def send(request):
            result = original_send(request)
            if (self.visible and result is not None
                    and result.retcode == self.fake.TRADE_RETCODE_DONE):
                row = dict(
                    ticket=result.order, identifier=result.order, symbol=request["symbol"],
                    type=request["type"], volume=request["volume"], price_open=request["price"],
                    price_current=request["price"], sl=request["sl"], tp=request["tp"],
                    profit=0.0, swap=0.0, magic=request["magic"],
                )
                row.update(self.fill_mutation)
                self.fake.positions.append(NS(**row))
            return result

        self.fake.order_send = send
        self.authorize = mock.Mock(return_value=True)
        self.service = build(self.fake)
        self.pin = ("123456", "TestBroker-Demo", "USD")
        self.expires_ms = NOW_UTC * 1000 + 10_000
        self.tick = self.fake.ticks["EURUSD"]
        self.params = dict(
            symbol="EURUSD", side="buy", entry_price=float(self.tick.ask),
            volume=0.1, stop_loss=round(self.tick.ask - 0.0020, 5),
            take_profit=round(self.tick.ask + 0.0050, 5), expires_ms=self.expires_ms,
        )
        self.entry = LiveEntry(self.fake, self.service, self.pin, self.authorize)

    def assert_rejected(self, exc, **overrides):
        with self.assertRaises(exc) as ctx:
            self.entry.open(**(self.params | overrides))
        self.assertEqual(self.fake.sent, [])
        return str(ctx.exception)

    def test_top1_worker_accepts_only_one_matching_scanner_pin(self):
        from live_entry import worker_symbols
        from symbols import SCANNER_DESK_SYMBOLS
        from scanner_hourly import NAMES
        self.assertEqual(SCANNER_DESK_SYMBOLS, tuple(NAMES))
        for symbol in SCANNER_DESK_SYMBOLS:
            self.assertEqual(worker_symbols(symbol, symbol), (symbol,))
        for raw, pin in [('AUDJPYc', None), ('AUDJPYc', 'GBPUSDc'), ('OTHER', 'OTHER'),
                         (','.join(SCANNER_DESK_SYMBOLS), 'AUDJPYc')]:
            with self.assertRaises(SystemExit):
                worker_symbols(raw, pin)

    def test_ether_profile_and_mock_market_fill(self):
        from live_entry import worker_symbols
        old = 'EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc'
        roster = old + ',ETHUSDc'
        self.assertNotIn('ETHUSDc', worker_symbols(old))
        self.assertIn('ETHUSDc', worker_symbols(roster))
        for invalid in (old + ',ETHUSD', roster + ',OTHER', 'ETHUSDc'):
            with self.assertRaises(SystemExit):
                worker_symbols(invalid)
        symbol = 'ETHUSDc'
        os.environ.update(MT5_ALLOWED_SYMBOLS=roster, MT5_ESTIMATED_COSTS_PER_LOT_ETHUSDC='10')
        info = vars(self.fake.symbols['BTCUSD']) | dict(name=symbol, currency_base='ETH', currency_margin='ETH', filling_mode=1)
        self.fake.symbols[symbol] = NS(**info)
        tick = self.fake.ticks[symbol] = self.fake.make_tick(3000, 100, age_s=1, point=0.01)
        seed_rates(self.fake, symbol)
        risk = self.service.position_size(symbol, 'buy', tick.ask, 2950)
        self.assertTrue(risk['approved'], risk['reasons'])
        self.entry.open(symbol=symbol, side='buy', entry_price=tick.ask, volume=risk['volume'],
                        stop_loss=2950, take_profit=3100, expires_ms=self.expires_ms)
        self.assertEqual([r['symbol'] for r in self.fake.sent], [symbol])

    def test_valid_opening_returns_deal_ticket(self):
        deal = self.entry.open(**self.params)
        self.assertEqual(deal, 12345)
        self.assertTrue(self.entry.attempted)
        self.assertEqual(len(self.fake.sent), 1)
        request = self.fake.sent[0]
        self.assertEqual(request["symbol"], "EURUSD")
        self.assertEqual(request["type"], self.fake.ORDER_TYPE_BUY)
        self.assertEqual(request["sl"], self.params["stop_loss"])
        self.assertEqual(request["tp"], self.params["take_profit"])
        self.assertEqual(request["magic"], DESK_MAGIC)
        self.assertEqual(request["type_filling"], self.fake.ORDER_FILLING_FOK)
        self.assertEqual(request["volume"], 0.1)
        self.authorize.assert_called_once_with()
        self.fake.order_check.assert_called_once_with(request)

    def test_explicit_no_fixed_tp_keeps_stop(self):
        self.assert_rejected(OrderRejectedError, no_fixed_tp=True)
        self.assert_rejected(OrderRejectedError, take_profit=None, no_fixed_tp=True, stop_loss=0)
        self.assertEqual(self.entry.open(**(self.params | {'take_profit': None, 'no_fixed_tp': True})), 12345)
        self.assertEqual(self.fake.sent[-1]['tp'], 0.0)
        self.assertEqual(self.fake.sent[-1]['sl'], self.params['stop_loss'])

    def test_missing_take_profit_is_rejected(self):
        for tp in (None, 0, 0.0, -1):
            with self.subTest(tp=tp):
                entry = LiveEntry(self.fake, self.service, self.pin, self.authorize)
                with self.assertRaises(OrderRejectedError):
                    entry.open(**(self.params | {"take_profit": tp}))
        self.assertEqual(self.fake.sent, [])

    def test_authorization_revoked_before_send(self):
        self.authorize.return_value = False
        self.assert_rejected(TradingDisabledError)
        self.assertTrue(self.entry.attempted is False)
        self.authorize.assert_called_once_with()

    def test_algo_trading_disabled_is_rejected(self):
        cases = (
            {"terminal_trade_allowed": False},
            {"tradeapi_disabled": True},
            {"account_trade_allowed": False},
            {"account_trade_expert": False},
        )
        for change in cases:
            with self.subTest(change=change):
                self.terminal.trade_allowed = change.get("terminal_trade_allowed", True)
                self.terminal.tradeapi_disabled = change.get("tradeapi_disabled", False)
                self.fake.account.trade_allowed = change.get("account_trade_allowed", True)
                self.fake.account.trade_expert = change.get("account_trade_expert", True)
                entry = LiveEntry(self.fake, self.service, self.pin, self.authorize)
                with self.assertRaises(TradingDisabledError):
                    entry.open(**self.params)
        self.assertEqual(self.fake.sent, [])

    def test_existing_position_or_pending_order_is_rejected(self):
        self.fake.positions.append(NS(ticket=1, identifier=1, symbol="EURUSD", type=0,
                                      volume=0.1, price_open=1.1, price_current=1.1,
                                      sl=1.09, tp=1.11, profit=0.0, swap=0.0, magic=0))
        self.assert_rejected(OrderRejectedError)
        self.fake.positions.clear()

        self.fake.orders_get.return_value = (NS(ticket=9),)
        self.assert_rejected(OrderRejectedError)
        self.assertEqual(self.fake.sent, [])

    def test_oversized_volume_is_rejected(self):
        self.assert_rejected(OrderRejectedError, volume=0.5)
        self.assert_rejected(OrderRejectedError, volume=200.0)

    def test_uncertain_result_is_never_retried(self):
        self.visible = False  # order_send reports DONE, but no position is visible
        self.entry.confirm_timeout_s = 0.05
        with self.assertRaises(OrderRejectedError) as ctx:
            self.entry.open(**self.params)
        self.assertEqual(str(ctx.exception), 'unconfirmed:no_position')
        self.assertEqual(len(self.fake.sent), 1)
        self.assertTrue(self.entry.attempted)
        with self.assertRaises(OrderRejectedError):
            self.entry.open(**self.params)
        self.assertEqual(len(self.fake.sent), 1)

    def test_broker_normalized_fill_is_confirmed(self):
        # GBP cases 31/12: correctly filled, then locked LIVE_UNCERTAIN.
        # SL/TP normalized by one tick, small adverse fill slip, and a
        # position identifier different from the order ticket must confirm.
        point = self.fake.symbols["EURUSD"].point
        self.fill_mutation = {
            "ticket": 203963946, "identifier": 203963946,
            "sl": self.params["stop_loss"] - point,
            "tp": self.params["take_profit"] + point,
            "price_open": self.params["entry_price"] + 3 * point,
        }
        deal = self.entry.open(**self.params)
        self.assertEqual(deal, 12345)
        self.assertEqual(self.entry.fill["ticket"], 203963946)
        self.assertEqual(self.entry.fill["sl"], self.fill_mutation["sl"])
        self.assertEqual(self.entry.fill["tp"], self.fill_mutation["tp"])
        self.assertEqual(self.entry.fill["volume"], 0.1)

    def test_delayed_position_visibility_is_polled(self):
        self.visible = False
        self.entry.confirm_timeout_s = 2.0
        self.entry.confirm_poll_s = 0.01
        original_get = self.fake.positions_get
        reads = {"after_send": 0}

        def positions_get(*args, **kwargs):
            rows = original_get(*args, **kwargs)
            if self.fake.sent and not self.fake.positions:
                reads["after_send"] += 1
                if reads["after_send"] >= 3:
                    request = self.fake.sent[0]
                    self.fake.positions.append(NS(
                        ticket=777, identifier=777, symbol=request["symbol"],
                        type=request["type"], volume=request["volume"],
                        price_open=request["price"], price_current=request["price"],
                        sl=request["sl"], tp=request["tp"], profit=0.0, swap=0.0,
                        magic=request["magic"]))
                    return tuple(self.fake.positions)
            return rows

        self.fake.positions_get = positions_get
        self.assertEqual(self.entry.open(**self.params), 12345)
        self.assertGreaterEqual(reads["after_send"], 3)
        self.assertEqual(len(self.fake.sent), 1)

    def test_wrong_symbol_or_excess_volume_still_locks_with_reason(self):
        for mutation, reason in (
            ({"symbol": "GBPUSD"}, 'unconfirmed:symbol_mismatch'),
            ({"volume": 0.11}, 'unconfirmed:volume_above_approved'),
            ({"volume": 0.09}, 'unconfirmed:volume_mismatch'),
            ({"sl": self.params["stop_loss"] - 0.0010}, 'unconfirmed:sl_mismatch'),
            ({"magic": 0}, 'unconfirmed:magic_mismatch'),
        ):
            with self.subTest(reason=reason):
                self.fake.positions.clear()
                self.fake.sent.clear()
                self.fill_mutation = mutation
                entry = LiveEntry(self.fake, self.service, self.pin, self.authorize)
                entry.confirm_timeout_s = 0.05
                with self.assertRaises(OrderRejectedError) as ctx:
                    entry.open(**self.params)
                self.assertEqual(str(ctx.exception), reason)
                self.assertTrue(entry.attempted)
                self.assertEqual(len(self.fake.sent), 1)

    def test_rejected_retcode_is_not_retried(self):
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_REQUOTE)
        with self.assertRaises(OrderRejectedError):
            self.entry.open(**self.params)
        with self.assertRaises(OrderRejectedError):
            self.entry.open(**self.params)
        self.assertEqual(len(self.fake.sent), 1)

    def test_failed_broker_check_is_rejected_before_send(self):
        self.fake.order_check.return_value = NS(retcode=10016)
        self.assert_rejected(OrderRejectedError)
        self.assertFalse(self.entry.attempted)


if __name__ == "__main__":
    unittest.main()
