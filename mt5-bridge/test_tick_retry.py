"""Offline regression tests for the analysis-only future quote retry."""
import os
import unittest
from copy import copy
from unittest import mock

from fake_mt5 import NOW_UTC, SERVER_OFFSET, FakeMt5
from market_data import iso_utc
from test_service import build, seed_rates

SYMBOLS = ('EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc')
ENV = {'MT5_ALLOWED_SYMBOLS': ','.join(SYMBOLS), 'MT5_SERVER_UTC_OFFSET_HOURS': '2',
       'MT5_ESTIMATED_COSTS_PER_LOT': '7', 'MT5_COSTS_CURRENCY': 'USD'}


@mock.patch.dict(os.environ, ENV, clear=True)
class TickRetryTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeMt5(NOW_UTC)
        for symbol in SYMBOLS:
            self.fake.symbols[symbol] = self.fake.symbols[symbol[:-1]]
        self.svc = build(self.fake)
        self.read = self.fake.symbol_info_tick = mock.Mock()
        sleeper = mock.patch('bridge_service.time.sleep')
        self.sleep = sleeper.start()
        self.addCleanup(sleeper.stop)

    def quote(self, ahead_ms, symbol='EURUSDc'):
        t = copy(self.fake.ticks[symbol[:-1]])
        t.time_msc = (NOW_UTC + SERVER_OFFSET) * 1000 + ahead_ms
        t.time = t.time_msc // 1000
        return t

    def test_analysis_rereads_once_with_new_timestamp_and_prices(self):
        for symbol, ms in zip(SYMBOLS, (1, 100, 50, 64)):
            with self.subTest(symbol=symbol, ms=ms):
                self.read.reset_mock()
                self.sleep.reset_mock()
                self.svc.clock = mock.Mock(side_effect=[NOW_UTC, NOW_UTC + .1])
                first, second = self.quote(ms, symbol), self.quote(90, symbol)
                first.bid += 1
                first.ask += 1
                self.read.side_effect = [first, second]
                result = self.svc.tick(symbol, retry_future=True)
                self.sleep.assert_called_once_with(.1)
                self.assertEqual(self.read.call_args_list, [mock.call(symbol)] * 2)
                self.assertTrue(result['fresh'])
                self.assertEqual(result['bid'], second.bid)
                self.assertEqual(result['as_of_utc'], iso_utc(NOW_UTC + .1))
                self.assertAlmostEqual(result['age_seconds'], .01, places=5)

    def test_no_retry_for_other_problems_or_strict_default(self):
        crossed = self.quote(64)
        crossed.ask = crossed.bid - .01
        wide = self.quote(64)
        wide.ask += .01
        inconsistent = self.quote(64)
        inconsistent.time -= 1
        for tick in (self.quote(101), self.quote(-31000), crossed, wide, inconsistent):
            with self.subTest(tick=tick):
                self.read.side_effect = [tick]
                self.assertFalse(self.svc.tick('EURUSDc', retry_future=True)['fresh'])
        self.read.side_effect = [self.quote(64), self.quote(0)]
        self.assertFalse(self.svc.tick('EURUSDc')['fresh'])
        self.assertTrue(self.svc.tick('EURUSDc', retry_future=True)['fresh'])
        self.sleep.assert_not_called()

    def test_second_invalid_quote_stays_blocked_or_raises(self):
        for second in (self.quote(1), self.quote(-31000), None):
            with self.subTest(second=second):
                self.sleep.reset_mock()
                self.read.side_effect = [self.quote(64), second]
                if second is None:
                    with self.assertRaisesRegex(RuntimeError, 'No tick'):
                        self.svc.tick('EURUSDc', retry_future=True)
                else:
                    self.assertFalse(self.svc.tick('EURUSDc', retry_future=True)['fresh'])
                self.sleep.assert_called_once_with(.1)

    def test_poll_and_snapshot_retry_but_still_enforce_spread(self):
        symbol = 'EURUSDc'
        seed_rates(self.fake, symbol)
        wide = self.quote(0)
        wide.ask += .01
        self.read.side_effect = [self.quote(64), self.quote(0), self.quote(64), wide]
        state = self.svc.poll_state([symbol])['symbols'][symbol]
        self.assertTrue(state['tick_fresh'])
        snap = self.svc.market_snapshot(symbol)
        self.assertTrue(snap['tick']['fresh'])
        self.assertFalse(snap['analysis_allowed'])
        self.assertTrue(any('spread' in reason for reason in snap['hold_reasons']))
        self.assertEqual(self.sleep.call_count, 2)
