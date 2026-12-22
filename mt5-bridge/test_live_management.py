"""Offline unit tests for LiveManagement.manage using the fake MT5 module and the real Risk Engine."""
import os
import unittest
from types import SimpleNamespace as NS
from unittest import mock

from test_live_entry import REAL_ENV
from test_order_exec import FakeResult, TradingFakeMt5
from test_service import build, seed_rates

from fake_mt5 import NOW_UTC
from order_exec import DESK_MAGIC, LiveManagement, OrderRejectedError, TradingDisabledError


class LiveManagementTests(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ, REAL_ENV, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.fake = TradingFakeMt5()
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_DONE)
        self.fake.DEAL_ENTRY_OUT = 1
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

        info = self.fake.symbols["EURUSD"]
        self.fake.symbols["EURUSD"] = NS(**{**vars(info), "filling_mode": 1})

        # Simulate the broker applying the accepted management request to the fake position.
        self.apply_fill = True
        original_send = self.fake.order_send

        def send(request):
            result = original_send(request)
            if result is None or result.retcode != self.fake.TRADE_RETCODE_DONE:
                return result
            if getattr(result, "volume", None) is None and "volume" in request:
                result.volume = request["volume"]
            if not self.apply_fill:
                return result
            if request.get("action") == self.fake.TRADE_ACTION_SLTP:
                for p in self.fake.positions:
                    if p.ticket == request["position"]:
                        p.sl = request["sl"]
                        p.tp = request["tp"]
                return result
            for p in list(self.fake.positions):
                if p.ticket == request["position"]:
                    remaining = round(p.volume - request["volume"], 8)
                    if remaining <= 0:
                        self.fake.positions.remove(p)
                    else:
                        p.volume = remaining
            return result

        self.fake.order_send = send
        self.authorize = mock.Mock(return_value=True)
        self.service = build(self.fake)
        self.pin = ("123456", "TestBroker-Demo", "USD")
        self.expires_ms = NOW_UTC * 1000 + 10_000
        self.m15 = self.service.market_snapshot("EURUSD")["timeframes"]["M15"]["quality"]["last_closed_close_utc"]
        self.defaults = dict(
            symbol="EURUSD", ticket=777, identifier=67890, deal=12345, side="buy",
            open_price=1.10000, initial_sl=1.09800, initial_volume=0.20, volume=0.20,
            sl=1.09800, tp=1.11000, action="SL", level=1.09900,
            expires_ms=self.expires_ms, m15=self.m15,
        )

    def set_tick(self, bid, spread_points=12):
        self.fake.ticks["EURUSD"] = self.fake.make_tick(bid, spread_points=spread_points, age_s=1)

    def add_fill(self, *, side="buy", ticket=777, identifier=67890, deal=12345,
                 open_price=1.10000, initial_sl=1.09800, initial_volume=0.20,
                 sl=None, tp=1.11000, profit=10.0, swap=0.0, magic=DESK_MAGIC):
        direction = self.fake.ORDER_TYPE_BUY if side == "buy" else self.fake.ORDER_TYPE_SELL
        sl = initial_sl if sl is None else sl
        p = NS(ticket=ticket, identifier=identifier, symbol="EURUSD", type=direction,
               price_open=open_price, price_current=open_price, volume=initial_volume,
               sl=sl, tp=tp, profit=profit, swap=swap, magic=magic)
        self.fake.positions.append(p)
        self.fake.deals[identifier] = [
            NS(entry=self.fake.DEAL_ENTRY_IN, ticket=deal, volume=initial_volume, type=direction,
               order=identifier, magic=DESK_MAGIC, symbol="EURUSD", commission=-0.1, fee=0.0),
        ]
        return p

    def manager(self):
        return LiveManagement(self.fake, self.service, self.pin, self.authorize)

    def manage(self, **overrides):
        mgr = self.manager()
        return mgr, mgr.manage(**(self.defaults | overrides))

    def assert_rejected(self, exc=OrderRejectedError, **overrides):
        mgr = self.manager()
        with self.assertRaises(exc):
            mgr.manage(**(self.defaults | overrides))
        self.assertEqual(self.fake.sent, [])
        self.assertFalse(mgr.attempted)
        return mgr

    def test_take_profit_tightens_tp(self):
        self.add_fill()
        mgr, ticket = self.manage(action="TP", level=1.10500)
        self.assertEqual(ticket, 777)
        request = self.fake.sent[-1]
        self.assertEqual(request["action"], self.fake.TRADE_ACTION_SLTP)
        self.assertEqual(request["position"], 777)
        self.assertEqual(request["sl"], 1.09800)
        self.assertEqual(request["tp"], 1.10500)
        self.assertEqual(request["magic"], DESK_MAGIC)
        self.assertTrue(mgr.attempted)
        self.assertEqual(self.fake.positions[0].tp, 1.10500)

    def test_take_profit_cannot_widen_or_noop(self):
        for level in (1.11000, 1.12000, 1.105001):
            with self.subTest(level=level):
                self.fake.positions.clear()
                self.fake.deals.clear()
                self.fake.sent.clear()
                self.add_fill()
                self.assert_rejected(action="TP", level=level)

    def test_no_target_stays_unset_while_tightening_stop(self):
        self.add_fill(tp=0.0)
        self.assert_rejected(action='TP', level=1.105, tp=None)
        self.assert_rejected(action='SL', level=1.097, tp=None)
        self.manage(action='SL', level=1.099, tp=None)
        self.assertEqual(self.fake.sent[-1]['tp'], 0.0)
        self.assertEqual(self.fake.sent[-1]['sl'], 1.099)

    def test_stop_loss_tightens_sl(self):
        self.add_fill()
        mgr, ticket = self.manage(action="SL", level=1.09900)
        self.assertEqual(ticket, 777)
        request = self.fake.sent[-1]
        self.assertEqual(request["action"], self.fake.TRADE_ACTION_SLTP)
        self.assertEqual(request["sl"], 1.09900)
        self.assertEqual(request["tp"], 1.11000)
        self.assertEqual(request["magic"], DESK_MAGIC)
        self.assertTrue(mgr.attempted)
        self.assertEqual(self.fake.positions[0].sl, 1.09900)

    def test_stop_loss_never_widens_or_crosses_price(self):
        for level in (1.09700, 1.10100, 1.09000):
            with self.subTest(level=level):
                self.fake.positions.clear()
                self.fake.deals.clear()
                self.fake.sent.clear()
                self.add_fill()
                self.assert_rejected(action="SL", level=level)

    def test_sell_sl_and_tp_use_inverted_signs(self):
        cases = (
            ("SL", 1.10100, 1.10100, 1.09500),
            ("TP", 1.09800, 1.10200, 1.09800),
        )
        for action, level, expected_sl, expected_tp in cases:
            with self.subTest(action=action):
                self.fake.positions.clear()
                self.fake.deals.clear()
                self.fake.sent.clear()
                self.add_fill(side="sell", open_price=1.10012, initial_sl=1.10200,
                              sl=1.10200, tp=1.09500)
                mgr, ticket = self.manage(action=action, side="sell", open_price=1.10012,
                                          initial_sl=1.10200, sl=1.10200, tp=1.09500, level=level)
                self.assertEqual(ticket, 777)
                request = self.fake.sent[-1]
                self.assertEqual(request["action"], self.fake.TRADE_ACTION_SLTP)
                self.assertEqual(request["sl"], expected_sl)
                self.assertEqual(request["tp"], expected_tp)
                self.assertTrue(mgr.attempted)

    def test_half_close_reduces_position(self):
        self.set_tick(1.10300)
        self.add_fill(sl=1.10200, initial_volume=0.20, profit=10.0)
        mgr, ticket = self.manage(action="HALF", level=None, sl=1.10200)
        self.assertEqual(ticket, 777)
        request = self.fake.sent[-1]
        self.assertEqual(request["action"], self.fake.TRADE_ACTION_DEAL)
        self.assertEqual(request["position"], 777)
        self.assertEqual(request["volume"], 0.10)
        self.assertEqual(request["price"], 1.10300)
        self.assertEqual(request["type"], self.fake.ORDER_TYPE_SELL)
        self.assertEqual(request["type_filling"], self.fake.ORDER_FILLING_FOK)
        self.assertEqual(request["magic"], DESK_MAGIC)
        self.assertTrue(mgr.attempted)
        self.assertEqual([p.volume for p in self.fake.positions], [0.10])

    def test_close_at_loss_sends_full_close(self):
        self.set_tick(1.09900)
        self.add_fill(profit=-25.0)
        mgr, ticket = self.manage(action="CLOSE", level=None)
        self.assertEqual(ticket, 777)
        request = self.fake.sent[-1]
        self.assertEqual(request["action"], self.fake.TRADE_ACTION_DEAL)
        self.assertEqual(request["volume"], 0.20)
        self.assertEqual(request["price"], 1.09900)
        self.assertEqual(request["type"], self.fake.ORDER_TYPE_SELL)
        self.assertTrue(mgr.attempted)
        self.assertEqual(self.fake.positions, [])

    def test_unauthorized_is_not_sent(self):
        self.add_fill()
        self.authorize.return_value = False
        mgr = self.manager()
        with self.assertRaises(OrderRejectedError):
            mgr.manage(**self.defaults)
        self.assertEqual(self.fake.sent, [])
        self.assertFalse(mgr.attempted)
        self.authorize.assert_called_once_with()

    def test_disabled_terminal_is_rejected(self):
        self.add_fill()
        self.terminal.trade_allowed = False
        self.assert_rejected(TradingDisabledError)

    def test_manual_or_changed_position_is_rejected(self):
        cases = (
            {"magic": 0},
            {"magic": 123},
            {"ticket": 778},
            {"initial_volume": 0.40},
            {"open_price": 1.10100},
        )
        for change in cases:
            with self.subTest(change=change):
                self.fake.positions.clear()
                self.fake.deals.clear()
                self.fake.sent.clear()
                self.add_fill(**change)
                self.assert_rejected(action="SL", level=1.09900)

    def test_position_changed_before_send_is_rejected(self):
        self.add_fill()

        def check(request):
            self.fake.positions[0].sl = 1.09850  # position changed while the broker checked
            return NS(retcode=0)

        self.fake.order_check = mock.Mock(side_effect=check)
        self.assert_rejected(action="SL", level=1.09900)

    def test_invalid_half_is_rejected(self):
        def fresh(bid=1.10300, **fill):
            self.fake.positions.clear()
            self.fake.deals.clear()
            self.fake.sent.clear()
            self.set_tick(bid)
            return self.add_fill(**fill)

        # Stop does not lock in the estimated fees.
        fresh(sl=1.09800)
        self.assert_rejected(action="HALF", level=None, sl=1.09800)

        # Floating profit does not cover the fees.
        fresh(sl=1.10200, profit=-15.0)
        self.assert_rejected(action="HALF", level=None, sl=1.10200)

        # Price has not moved one risk distance in profit yet.
        fresh(bid=1.10150, sl=1.10050)
        self.assert_rejected(action="HALF", level=None, sl=1.10050)

        # HALF already taken once.
        fresh(sl=1.10200)
        self.fake.positions[0].volume = 0.10
        self.fake.deals[67890].append(NS(
            entry=self.fake.DEAL_ENTRY_OUT, ticket=222, volume=0.10,
            type=self.fake.ORDER_TYPE_BUY, order=67890, magic=DESK_MAGIC,
            symbol="EURUSD", commission=0.0, fee=0.0))
        self.assert_rejected(action="HALF", level=None, sl=1.10200, volume=0.10)

        # Half volume below the broker volume step.
        fresh(sl=1.10200, initial_volume=0.03)
        self.assert_rejected(action="HALF", level=None, sl=1.10200,
                             initial_volume=0.03, volume=0.03)

        # Volume is neither the initial volume nor half of it.
        fresh(sl=1.10200)
        self.assert_rejected(action="HALF", level=None, sl=1.10200, volume=0.15)

        # HALF must not carry a level.
        fresh(sl=1.10200)
        self.assert_rejected(action="HALF", level=1.10000, sl=1.10200)

    def test_uncertain_result_is_never_retried(self):
        cases = (
            ("none", None, True),
            ("rejected", FakeResult(self.fake.TRADE_RETCODE_REQUOTE), True),
            ("invisible", FakeResult(self.fake.TRADE_RETCODE_DONE), False),
        )
        for name, result, apply_fill in cases:
            with self.subTest(case=name):
                self.fake.positions.clear()
                self.fake.deals.clear()
                self.fake.sent.clear()
                self.set_tick(1.10300)
                self.fake.result = result
                self.apply_fill = apply_fill
                self.add_fill(sl=1.10200)
                mgr = self.manager()
                params = self.defaults | {"action": "HALF", "level": None, "sl": 1.10200}
                with self.assertRaises(OrderRejectedError):
                    mgr.manage(**params)
                self.assertEqual(len(self.fake.sent), 1)
                self.assertTrue(mgr.attempted)
                with self.assertRaises(OrderRejectedError):
                    mgr.manage(**params)
                self.assertEqual(len(self.fake.sent), 1)


if __name__ == "__main__":
    unittest.main()
