"""Offline only: synthetic NTP replies, monotonic clocks and fake terminal quotes."""
import os
import struct
import unittest
from unittest.mock import Mock, patch

import analysis_clock as ac
from fake_mt5 import FakeMt5, NOW_UTC, SERVER_OFFSET
from market_data import iso_utc
from test_service import build, seed_rates
from test_tick_retry import ENV


class ClockTests(unittest.TestCase):
    def test_packet_validation_without_network(self):
        def reply(packet):
            data = bytearray(packet)
            data[0:2] = bytes([0x24, 2])
            data[24:32] = packet[40:48]
            data[32:40] = data[40:48] = struct.pack('!Q', int((NOW_UTC + ac._EPOCH + .45) * 2**32))
            for i, value in changes.items():
                data[i] = value
            return data

        with patch.object(ac.socket, 'socket') as sock:
            udp = sock.return_value.__enter__.return_value
            udp.getpeername.return_value = ('192.0.2.1', 123)
            udp.recv.side_effect = lambda _: reply(udp.send.call_args.args[0])
            for changes, delay in [({}, .04), ({0: 0xe4}, .04), ({1: 0}, .04), ({0: 0x23}, .04),
                                   ({31: 1}, .04), ({}, .2)]:
                with self.subTest(changes=changes, delay=delay), patch.object(ac.time, 'time', side_effect=[NOW_UTC, NOW_UTC + delay]), patch.object(ac.time, 'monotonic', side_effect=[1, 1 + delay]):
                    result = ac._sample('example.invalid')
                    if changes or delay > .15:
                        self.assertIsNone(result)
                    else:
                        self.assertAlmostEqual(result.offset, .43, places=5)

    def test_consensus_and_bound(self):
        first = ac.Sample(.425, .04, 'A')
        second = ac.Sample(.423, .04, 'B')
        with patch.object(ac, '_sample', side_effect=[first, second, TimeoutError()]):
            evidence = ac._measure()
        self.assertAlmostEqual(evidence.supported_lead, .403)
        for third in (None, first, ac.Sample(.49, .04, 'B'), ac.Sample(-.4, .04, 'B'), ac.Sample(2.1, .02, 'B')):
            with self.subTest(third=third), patch.object(ac, '_sample', side_effect=[first, third, None]):
                self.assertIsNone(ac._measure())
        with patch.object(ac, '_sample', side_effect=[first, second, ac.Sample(.2, .04, 'C')]):
            self.assertIsNone(ac._measure())

    def test_expiry_clock_jump_and_unexplained_lead(self):
        proof = ac.Evidence(NOW_UTC, 1, .40)
        self.assertTrue(proof.covers(.38, NOW_UTC + 5, 6))
        for ahead, elapsed, wall in [(.401, 1, 1), (.3, 80, 80), (.3, 1, 1.1), (.3, -1, -1), (0, 0, 0)]:
            self.assertFalse(proof.covers(ahead, NOW_UTC + wall, 1 + elapsed))

    def test_cold_cache_does_not_wait_or_spawn_per_agent(self):
        clock = ac.AnalysisClock()
        with patch.object(ac.threading, 'Thread') as worker:
            for _ in range(10):
                self.assertFalse(clock.supports(.3, NOW_UTC))
            worker.return_value.start.assert_called_once()
            with patch.object(ac, '_measure', return_value=None):
                clock._refresh()
            self.assertFalse(clock.supports(.3, NOW_UTC))
            worker.return_value.start.assert_called_once()


@patch.dict(os.environ, ENV, clear=True)
class AnalysisDelayTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeMt5(NOW_UTC)
        self.symbol = 'BTCUSDc'
        self.fake.symbols[self.symbol] = self.fake.symbols['BTCUSD']
        seed_rates(self.fake, self.symbol)
        self.svc = build(self.fake)
        self.t = self.fake.ticks['BTCUSD']
        self.fake.symbol_info_tick = Mock(return_value=self.t)
        self.now = NOW_UTC
        self.svc.clock = lambda: self.now
        self.clock = Mock(spec=ac.AnalysisClock)
        self.clock.supports.return_value = True
        self.quote(360)
        self.sleep = self.enterContext(patch('bridge_service.time.sleep', side_effect=self.advance))
        self.enterContext(patch('bridge_service.time.monotonic', side_effect=lambda: self.now - NOW_UTC))

    def advance(self, seconds):
        # Match the microsecond precision of serialized snapshot timestamps.
        self.now = round(self.now + seconds + .001, 6)

    def quote(self, ms):
        self.t.time_msc = (NOW_UTC + SERVER_OFFSET) * 1000 + ms
        self.t.time = self.t.time_msc // 1000

    def read(self):
        return self.svc.tick(self.symbol, retry_future=True, analysis_clock=self.clock)

    def test_real_timestamp_preserved_and_strict_defaults(self):
        self.assertFalse(self.svc.tick(self.symbol)['fresh'])
        self.assertFalse(self.svc.market_snapshot(self.symbol)['analysis_allowed'])
        self.sleep.assert_not_called()
        for ms in (360, 1000, 2000):
            self.now = NOW_UTC
            self.quote(ms)
            tick = self.read()
            self.assertTrue(tick['fresh'])
            self.assertEqual(tick['time_utc'], iso_utc(NOW_UTC + ms / 1000))
            self.assertEqual(tick['as_of_utc'], iso_utc(self.now))
            self.assertGreaterEqual(tick['age_seconds'], 0)
            self.assertEqual(tick['bid'], self.t.bid)
            self.assertLessEqual(self.sleep.call_args.args[0], 2)

    def test_unverified_excessive_stale_or_invalid_remain_blocked(self):
        self.clock.supports.return_value = False
        self.assertFalse(self.read()['fresh'])
        self.clock.supports.return_value = True
        for ms in (2001, -31000):
            self.quote(ms)
            self.assertFalse(self.read()['fresh'])
        self.quote(360)
        self.t.time -= 1
        self.assertFalse(self.read()['fresh'])
        self.quote(360)
        self.t.ask = self.t.bid + 100000
        self.assertFalse(self.read()['fresh'])
        self.t.ask = self.t.bid - .01
        self.assertFalse(self.read()['fresh'])
        self.sleep.assert_not_called()

    def test_no_early_release_or_expired_proof(self):
        self.sleep.side_effect = None
        self.assertFalse(self.read()['fresh'])
        self.sleep.side_effect = self.advance
        self.clock.supports.side_effect = [True, False]
        self.assertFalse(self.read()['fresh'])

    def test_analysis_paths_use_verified_wait_only_on_opt_in(self):
        self.assertFalse(self.svc.poll_state([self.symbol])['symbols'][self.symbol]['tick_fresh'])
        poll = self.svc.poll_state([self.symbol], analysis_clock=self.clock)
        self.assertTrue(poll['symbols'][self.symbol]['tick_fresh'])
        self.now = NOW_UTC
        snap = self.svc.market_snapshot(self.symbol, analysis_clock=self.clock)
        self.assertTrue(snap['analysis_allowed'], snap['hold_reasons'])
        self.now = NOW_UTC
        context = self.svc.desk_context(self.symbol, analysis_clock=self.clock)
        self.assertEqual(context['status'], 'OK', context.get('reason'))
        self.assertEqual(self.sleep.call_count, 3)

    def test_mcp_keeps_clock_off_by_default(self):
        import server
        with patch.object(server, 'service') as svc:
            for tool, target, arg in [(server.mt5_get_tick, svc.tick, self.symbol),
                                      (server.mt5_get_market_context, svc.desk_context, self.symbol),
                                      (server.mt5_get_market_snapshot, svc.market_snapshot, self.symbol),
                                      (server.mt5_poll_state, svc.poll_state, [self.symbol])]:
                tool(arg, verified_analysis_clock=True)
                self.assertIs(target.call_args.kwargs['analysis_clock'], server._analysis_clock)
                tool(arg)
                self.assertIsNone(target.call_args.kwargs['analysis_clock'])
            server.mt5_calculate_position_size(self.symbol, 'buy', 100, 99)
            svc.position_size.assert_called_once_with(self.symbol, 'buy', 100, 99)
