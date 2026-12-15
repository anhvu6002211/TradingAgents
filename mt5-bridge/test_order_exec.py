"""Tests for the order executor: arming, mandatory stop-loss, and rejection handling."""
import unittest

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
    TRADE_ACTION_DEAL = 1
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
        # The real broker answers with a retcode; here the accepted filling names stand in for it.
        names = {self.ORDER_FILLING_FOK: "FOK", self.ORDER_FILLING_IOC: "IOC",
                 self.ORDER_FILLING_RETURN: "RETURN"}
        if names.get(request["type_filling"]) not in self.fillings_accepted:
            return FakeResult(self.TRADE_RETCODE_INVALID_FILL)
        return self.result

    def last_error(self):
        return (0, "no error")


def executor(fake, enabled=True):
    return OrderExecutor(fake, TradingGate(enabled=enabled))


class OrderExecTests(unittest.TestCase):
    def setUp(self):
        self.fake = TradingFakeMt5()
        self.fake.result = FakeResult(self.fake.TRADE_RETCODE_DONE)

    def test_disabled_by_default(self):
        with self.assertRaises(PermissionError):
            executor(TradingFakeMt5(), enabled=False).place_order(
                symbol="EURUSD", side="buy", volume=0.1, stop_loss=1.0
            )

    def test_buy_order_reaches_order_send_with_sl(self):
        result = executor(self.fake).place_order(
            symbol="EURUSD", side="buy", volume=0.1, stop_loss=1.05, take_profit=1.10
        )
        self.assertTrue(result["placed"])
        request = self.fake.sent[-1]
        self.assertEqual(request["symbol"], "EURUSD")
        self.assertEqual(request["type"], self.fake.ORDER_TYPE_BUY)
        self.assertEqual(request["sl"], 1.05)
        self.assertEqual(request["tp"], 1.10)
        self.assertEqual(request["magic"], DESK_MAGIC)
        self.assertEqual(result["deal_ticket"], 12345)

    def test_stop_loss_is_mandatory(self):
        for sl in (None, 0, -1, "x"):
            with self.subTest(sl=sl), self.assertRaises(OrderRejectedError):
                executor(self.fake).place_order(
                    symbol="EURUSD", side="sell", volume=0.1, stop_loss=sl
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
            executor(self.fake).place_order(symbol="EURUSD", side="buy", volume=0.1, stop_loss=1.0)

    def test_invalid_fill_falls_back_to_next_mode(self):
        self.fake.fillings_accepted = {"FOK", "RETURN"}
        result = executor(self.fake).place_order(symbol="EURUSD", side="buy", volume=0.1, stop_loss=1.0)
        self.assertTrue(result["placed"])
        self.assertEqual(len(self.fake.sent), 2)
        self.assertNotEqual(
            self.fake.sent[0]["type_filling"], self.fake.sent[1]["type_filling"]
        )

    def test_unknown_symbol_never_reaches_order_send(self):
        with self.assertRaises(OrderRejectedError):
            executor(self.fake).place_order(symbol="NOPE", side="buy", volume=0.1, stop_loss=1.0)
        self.assertEqual(self.fake.sent, [])


if __name__ == "__main__":
    unittest.main()
