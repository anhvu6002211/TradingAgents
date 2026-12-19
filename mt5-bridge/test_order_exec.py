"""Tests for the order executor: arming, mandatory stop-loss, and rejection handling."""
import unittest
import os
from unittest import mock
from types import SimpleNamespace as NS
from test_service import build, seed_rates

from fake_mt5 import FakeMt5, NOW_UTC
from order_exec import (
    DESK_MAGIC,
    OrderExecutor,
    OrderRejectedError,
    TradingGate,
)


class FakeResult:
    def __init__(self, retcode, deal=12345, order=67890, comment=""):
        self.retcode = retcode
        self.deal = deal
        self.order = order
        self.comment = comment


class TradingFakeMt5(FakeMt5):
    """FakeMt5 plus a scripted order_send, so the executor's path is testable."""

    TRADE_RETCODE_DONE = 10009
    TRADE_RETCODE_REQUOTE = 10004
    TRADE_RETCODE_INVALID_FILL = 10030
    DEAL_ENTRY_IN = 0
    TRADE_ACTION_DEAL = 1
    TRADE_ACTION_SLTP = 2
    ORDER_TIME_GTC = 0
    ORDER_FILLING_IOC = 1
    ORDER_FILLING_FOK = 0
    ORDER_FILLING_RETURN = 2

    def __init__(self):
        super().__init__(NOW_UTC)
        self.sent = []
        self.result = None
        self.fillings_accepted = {"IOC", "FOK", "RETURN"}

    def order_send(self, request):
        self.sent.append(request)
        if "type_filling" not in request:  # TRADE_ACTION_SLTP carries no filling mode
            return self.result
        # The real broker answers with a retcode; here the accepted filling names stand in for it.
        names = {self.ORDER_FILLING_FOK: "FOK", self.ORDER_FILLING_IOC: "IOC",
                 self.ORDER_FILLING_RETURN: "RETURN"}
        if names.get(request["type_filling"]) not in self.fillings_accepted:
            return FakeResult(self.TRADE_RETCODE_INVALID_FILL)
        return self.result

    def last_error(self):
        return (0, "no error")


def executor(fake, enabled=True):
    seed_rates(fake, "EURUSD")
    result = OrderExecutor(fake, TradingGate(enabled=enabled), build(fake))
    result._submit = fake.order_send  # The production sink is permanently disabled.
    return result


ENV = {"MT5_ALLOWED_SYMBOLS": "EURUSD,GBPUSD", "MT5_ESTIMATED_COSTS_PER_LOT": "7", "MT5_COSTS_CURRENCY": "USD"}


@mock.patch.dict(os.environ, ENV, clear=True)
class OrderExecTests(unittest.TestCase):
    def setUp(self):
        self.fake = TradingFakeMt5()
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_DONE)

    def test_disabled_by_default(self):
        with self.assertRaises(PermissionError):
            executor(TradingFakeMt5(), enabled=False).place_order(
                symbol="EURUSD", side="buy", entry_price=1.10012, volume=0.1, stop_loss=1.09812
            )

    def test_buy_order_reaches_order_send_with_sl(self):
        result = executor(self.fake).place_order(
            symbol="EURUSD", side="buy", entry_price=1.10012, volume=0.1, stop_loss=1.09812, take_profit=1.11
        )
        self.assertTrue(result["placed"])
        request = self.fake.sent[-1]
        self.assertEqual(request["symbol"], "EURUSD")
        self.assertEqual(request["type"], self.fake.ORDER_TYPE_BUY)
        self.assertEqual(request["sl"], 1.09812)
        self.assertEqual(request["tp"], 1.11)
        self.assertEqual(request["magic"], DESK_MAGIC)
        self.assertEqual(result["deal_ticket"], 12345)

    def test_stop_loss_is_mandatory(self):
        for sl in (None, 0, -1, "x"):
            with self.subTest(sl=sl), self.assertRaises(OrderRejectedError):
                executor(self.fake).place_order(
                    symbol="EURUSD", side="sell", entry_price=1.10000, volume=0.1, stop_loss=sl
                )
        self.assertEqual(self.fake.sent, [])

    def test_bad_side_and_volume_rejected_before_mt5(self):
        with self.assertRaises(OrderRejectedError):
            executor(self.fake).place_order(symbol="EURUSD", side="up", volume=0.1, stop_loss=1.0)
        with self.assertRaises(OrderRejectedError):
            executor(self.fake).place_order(symbol="EURUSD", side="buy", volume=0, stop_loss=1.0)
        self.assertEqual(self.fake.sent, [])

    def test_rejection_retcode_raises(self):
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_REQUOTE)
        with self.assertRaises(OrderRejectedError):
            executor(self.fake).place_order(symbol="EURUSD", side="buy", entry_price=1.10012, volume=0.1, stop_loss=1.09812)

    def test_invalid_fill_falls_back_to_next_mode(self):
        self.fake.fillings_accepted = {"FOK", "RETURN"}
        result = executor(self.fake).place_order(symbol="EURUSD", side="buy", entry_price=1.10012, volume=0.1, stop_loss=1.09812)
        self.assertTrue(result["placed"])
        self.assertEqual(len(self.fake.sent), 2)
        self.assertNotEqual(
            self.fake.sent[0]["type_filling"], self.fake.sent[1]["type_filling"]
        )

    def test_entry_checks_again_at_execution(self):
        params = dict(symbol="EURUSD", side="buy", volume=0.1, entry_price=1.10012, stop_loss=1.09812)
        ex = executor(self.fake)
        for change in ({"entry_price": 1.2}, {"volume": 1}, {"volume": 0.001}, {"volume": 0.015},
                       {"volume": float("nan")}, {"take_profit": 1.09}, {"entry_price": None}):
            with self.subTest(change=change), self.assertRaises(OrderRejectedError):
                ex.place_order(**(params | change))
        self.fake.account.equity = 100
        with self.assertRaises(OrderRejectedError):
            ex.place_order(**params)
        self.fake.account.equity = 10000
        self.fake.positions.append(NS(magic=0))
        with self.assertRaises(OrderRejectedError):
            ex.place_order(**params)
        self.fake.positions.clear()
        self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, 12, 45)
        with self.assertRaises(OrderRejectedError):
            ex.place_order(**params)
        self.assertFalse(self.fake.sent)

    def test_no_second_entry_when_fill_not_visible(self):
        ex = executor(self.fake)
        params = dict(symbol="EURUSD", side="buy", volume=0.1, entry_price=1.10012, stop_loss=1.09812)
        ex.place_order(**params)
        with self.assertRaises(OrderRejectedError):
            ex.place_order(**params)
        self.assertEqual(len(self.fake.sent), 1)

    def test_unknown_symbol_never_reaches_order_send(self):
        with self.assertRaises(OrderRejectedError):
            executor(self.fake).place_order(symbol="NOPE", side="buy", entry_price=1.10012, volume=0.1, stop_loss=1.09812)
        self.assertEqual(self.fake.sent, [])


@mock.patch.dict(os.environ, ENV, clear=True)
class ModifyCloseTests(unittest.TestCase):
    """Position management: desk-magic ownership, tighten-only stops, partial close bounds."""

    def setUp(self):
        self.fake = TradingFakeMt5()
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_DONE)
        self.ex = executor(self.fake)

    def add_position(self, **overrides):
        fields = dict(ticket=777, symbol="EURUSD", type=self.fake.POSITION_TYPE_BUY, volume=0.20,
                      price_open=1.1000, price_current=1.1050, sl=1.0950, tp=1.1200,
                      profit=10.0, swap=0.0, magic=DESK_MAGIC)
        fields.update(overrides)
        position = NS(**fields)
        self.fake.positions.append(position)
        self.fake.deals[777] = [NS(entry=0, commission=-0.1, fee=0.0)]
        return position

    def test_disabled_gate_blocks_modify_and_close(self):
        self.add_position()
        ex = executor(self.fake, enabled=False)
        with self.assertRaises(PermissionError):
            ex.modify_position(ticket=777, stop_loss=1.0980)
        with self.assertRaises(PermissionError):
            ex.close_position(ticket=777)

    def test_modify_refuses_non_desk_position(self):
        self.add_position(magic=123)
        with self.assertRaises(OrderRejectedError):
            self.ex.modify_position(ticket=777, stop_loss=1.0980)
        self.assertEqual(self.fake.sent, [])

    def test_modify_refuses_wider_stop_on_buy(self):
        self.add_position()
        with self.assertRaises(OrderRejectedError):
            self.ex.modify_position(ticket=777, stop_loss=1.0900)  # further below price = wider loss
        self.assertEqual(self.fake.sent, [])

    def test_modify_tightening_stop_sends_sltp(self):
        self.add_position()
        result = self.ex.modify_position(ticket=777, stop_loss=1.0980)
        self.assertTrue(result["modified"])
        request = self.fake.sent[-1]
        self.assertEqual(request["action"], self.fake.TRADE_ACTION_SLTP)
        self.assertEqual(request["sl"], 1.0980)

    def test_close_full_and_partial(self):
        self.add_position()
        full = self.ex.close_position(ticket=777)
        self.assertTrue(full["closed"])
        self.assertEqual(full["volume_closed"], 0.20)
        partial = self.ex.close_position(ticket=777, volume=0.10)
        self.assertEqual(partial["volume_closed"], 0.10)
        self.assertAlmostEqual(partial["volume_remaining"], 0.10)

    def test_partial_close_rejects_bad_volumes(self):
        self.add_position()
        with self.assertRaises(OrderRejectedError):
            self.ex.close_position(ticket=777, volume=0.30)  # not below open volume
        # Remainder (0.20 - 0.19 = 0.01) below a 0.05 broker minimum must be refused.
        self.fake.symbols["EURUSD"] = self.fake.symbols["EURUSD"].__class__(
            **{**vars(self.fake.symbols["EURUSD"]), "volume_min": 0.05}
        )
        with self.assertRaises(OrderRejectedError):
            self.ex.close_position(ticket=777, volume=0.19)

    def test_partial_never_rounds_up_repeats_or_takes_a_loss(self):
        row = self.add_position(profit=-5.0)
        with self.assertRaises(OrderRejectedError):
            self.ex.close_position(ticket=777, volume=0.1)
        row.profit = 5.0
        for volume in (0.03, 0.2, 0.199, 0.0):
            with self.assertRaises(OrderRejectedError):
                self.ex.close_position(ticket=777, volume=volume)
        self.ex.close_position(ticket=777, volume=0.1)
        with self.assertRaises(OrderRejectedError):
            self.ex.close_position(ticket=777, volume=0.1)
        self.fake.deals[777].append(NS(entry=1, commission=0, fee=0))
        with self.assertRaises(OrderRejectedError):
            executor(self.fake).close_position(ticket=777, volume=0.1)
        self.assertEqual(len(self.fake.sent), 1)

    def test_close_refuses_non_desk_position(self):
        self.add_position(magic=999)
        with self.assertRaises(OrderRejectedError):
            self.ex.close_position(ticket=777)


if __name__ == "__main__":
    unittest.main()
