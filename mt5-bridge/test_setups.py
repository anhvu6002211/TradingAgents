"""Synthetic M15 fixtures, local CSV and fake-terminal bridge only."""
import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fake_mt5 import FakeMt5, NOW_UTC
from market_analysis import detect, replay, KINDS
from market_analysis.quality import Bar, utc
from replay_market import main
from test_service import ENV, build, seed_rates


def history(kind):
    start = 1800000000
    rows = [Bar(start + i * 900, 100, 105, 95, 100, 50) for i in range(62)]
    if kind == 'TREND_PULLBACK':
        rows = [Bar(start + i * 900, 100+i, 102+i, 99+i, 101+i, 50) for i in range(62)]
    end = {
        'TREND_PULLBACK': [(162, 163, 159, 160), (160, 165, 160, 164)],
        'BREAKOUT_RETEST': [(104, 108, 104, 107), (106, 109, 105, 108)],
        'RANGE_REVERSAL': [(100, 105, 95, 100), (96, 101, 95, 100)],
        'VWAP_REVERSION': [(100, 101, 95, 96), (96, 100, 96, 99)],
        'LIQUIDITY_SWEEP': [(100, 105, 95, 100), (96, 102, 94, 101)],
    }[kind]
    for ohlc in end:
        rows.append(Bar(start + len(rows) * 900, *ohlc, 50))
    return tuple(rows)


class WatchTests(unittest.TestCase):
    def test_each_pattern_both_directions(self):
        for kind in KINDS:
            bars = history(kind)
            mirror = tuple(Bar(b.time, 300-b.open, 300-b.low, 300-b.high, 300-b.close, b.ticks) for b in bars)
            for side, data in [('LONG', bars), ('SHORT', mirror)]:
                with self.subTest(kind=kind, side=side):
                    matches = [w for w in detect(data, 1) if w['kind'] == kind]
                    self.assertEqual(len(matches), 1)
                    candidate = matches[0]
                    self.assertEqual(candidate['status'], 'WATCHLIST')
                    self.assertEqual(candidate['side'], side)
                    self.assertNotIn('volume', candidate)
                    self.assertEqual(candidate['as_of_utc'], utc(data[-1].time + 900))
                    prices = [candidate[k] for k in ('stop', 'invalidation', 'trigger')]
                    self.assertEqual(prices, sorted(prices, reverse=side == 'SHORT'))

    def test_missing_bars_and_no_lookahead(self):
        bars = history('LIQUIDITY_SWEEP')
        self.assertFalse(detect(bars[:20] + bars[21:], 1))
        self.assertFalse(detect(bars[-10:], 1))
        for price in (80, 120):
            end = Bar(bars[-1].time + 900, price, price+1, price-1, price, 50)
            result = replay((*bars, end), tick_size=1, horizon_bars=1)
            self.assertEqual(result['checkpoints'][0]['observation']['watchlist'], detect(bars, 1))
            self.assertEqual(result['setup_counts']['LIQUIDITY_SWEEP'], 1)

    def test_local_csv(self):
        bars = history('BREAKOUT_RETEST')
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as root, contextlib.redirect_stdout(output):
            path = Path(root) / 'fixture.csv'
            path.write_text('time_utc,open,high,low,close,tick_volume\n' + ''.join(
                f'{utc(b.time)},{b.open},{b.high},{b.low},{b.close},{b.ticks}\n' for b in bars)
                + f'{utc(bars[-1].time + 900)},100,102,99,101,50\n', encoding='utf-8')
            main([str(path), '--tick-size', '1', '--history', '64', '--horizon', '1', '--step', '1'])
        report = json.loads(output.getvalue())
        self.assertEqual(set(report['setup_counts']), set(KINDS))
        self.assertEqual(report['setup_counts']['BREAKOUT_RETEST'], 1)


@patch.dict(os.environ, ENV, clear=True)
class DeskBridgeTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeMt5(NOW_UTC)
        seed_rates(self.fake, 'EURUSD')
        self.service = build(self.fake)

    def test_desk_projection_and_stale(self):
        with patch.object(self.service, 'market_snapshot', wraps=self.service.market_snapshot) as read:
            value = self.service.desk_context('EURUSD')
            read.assert_called_once()
        self.assertEqual(value['status'], 'OK')
        self.assertGreater(value['m15_tick_vwap'], 0)
        self.assertEqual(set(value), {'schema_version','symbol','source','status','as_of_utc','expires_utc',
                                      'quality','m15_profile','regime','sessions','m15_tick_vwap','watchlist'})
        bundle = self.service.market_context('EURUSD')
        with patch.object(self.service, 'market_context', return_value=bundle):
            self.service.clock = lambda: NOW_UTC + 31
            self.assertEqual(self.service.desk_context('EURUSD')['reason'], 'STALE')
        self.service.clock = lambda: NOW_UTC
        self.fake.ticks['EURUSD'] = self.fake.make_tick(1.1, 12, age_s=120)
        with patch('bridge_service.build_market_context') as engine:
            self.assertEqual(self.service.desk_context('EURUSD'),
                             {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': 'TICK_INVALID'})
            engine.assert_not_called()

    def test_good_poll_does_not_guarantee_full_context(self):
        for tf in ('H4', 'M15'):
            with self.subTest(tf=tf):
                seed_rates(self.fake, 'EURUSD')
                rows = self.fake.rates['EURUSD', getattr(self.fake, 'TIMEFRAME_' + tf)]
                del rows[-3:]
                poll = self.service.poll_state(['EURUSD'])['symbols']['EURUSD']
                self.assertTrue(poll['h1_valid'] and not poll['h1_stale'] and poll['tick_fresh'])
                self.assertEqual(self.service.desk_context('EURUSD'),
                                 {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': tf + '_STALE'})

    def test_desk_hold_codes_do_not_forward_snapshot_text(self):
        self.fake.ticks['EURUSD'] = self.fake.make_tick(1.1, 50, age_s=2)
        snapshot = self.service.market_snapshot('EURUSD')
        self.assertFalse(snapshot['analysis_allowed'])
        snapshot['hold_reasons'] = ['private broker text']
        with patch.object(self.service, 'market_snapshot', return_value=snapshot):
            self.assertEqual(self.service.desk_context('EURUSD'),
                             {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': 'SPREAD_LIMIT'})
            snapshot['timeframes']['H1']['quality']['valid'] = False
            self.assertEqual(self.service.desk_context('EURUSD')['reason'], 'H1_INVALID')

    def test_desk_reports_validation_codes_but_never_raw_errors(self):
        from market_analysis import InvalidData
        snapshot = self.service.market_snapshot('EURUSD')
        with patch.object(self.service, 'market_snapshot', return_value=snapshot):
            snapshot['tick']['time_utc'] = utc(NOW_UTC + 1)
            self.assertEqual(self.service.desk_context('EURUSD')['reason'], 'FUTURE_TICK')
            snapshot['tick']['time_utc'] = utc(NOW_UTC - 31)
            self.assertEqual(self.service.desk_context('EURUSD')['reason'], 'STALE_TICK')
            snapshot['tick']['time_utc'] = utc(NOW_UTC)
            snapshot['timeframes']['H1']['rows'][-1][5] = -1
            self.assertEqual(self.service.desk_context('EURUSD')['reason'], 'INVALID_TICK_VOLUME')
            with patch('bridge_service.build_market_context', side_effect=InvalidData('PRIVATE')):
                self.assertEqual(self.service.desk_context('EURUSD'),
                                 {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': 'INVALID_DATA'})

    def test_vnc_sizing_respects_both_caps_without_conversion(self):
        self.fake.account.currency = 'VNC'
        self.fake.account.balance = 10_000
        ask = self.fake.ticks['EURUSD'].ask
        with patch.dict(os.environ, MT5_COSTS_CURRENCY='VNC'):
            for equity, cap in [(5_000, 50), (12_000, 100)]:
                self.fake.account.equity = equity
                result = self.service.position_size('EURUSD', 'buy', ask, ask - .002)
                self.assertEqual(result['decision'], 'RISK_APPROVED')
                self.assertEqual(result['account_currency'], 'VNC')
                self.assertEqual(result['sizing']['per_trade_cap'], cap)
                self.assertEqual(result['sizing']['total_risk_cap'], cap)
                self.assertLessEqual(result['sizing']['estimated_risk'], cap)

    def test_missing_or_mismatched_fees_block_sizing_but_not_market_poll(self):
        for unit, fee in [('', '7'), ('USC', '7'), ('USD', '')]:
            with patch.dict(os.environ, MT5_COSTS_CURRENCY=unit, MT5_ESTIMATED_COSTS_PER_LOT=fee):
                self.assertEqual(self.service.health()['fee_checks']['EURUSD']['status'], 'BLOCKED')
                poll = self.service.poll_state(['EURUSD'])['symbols']['EURUSD']
                self.assertTrue(poll['ok'])
                self.assertEqual(poll['fee_check']['status'], 'BLOCKED')
                ask = self.fake.ticks['EURUSD'].ask
                self.assertEqual(self.service.position_size('EURUSD', 'buy', ask, ask-.002)['decision'], 'HOLD')
        with patch.dict(os.environ, MT5_ESTIMATED_COSTS_PER_LOT='bad'):
            self.assertEqual(self.service.health()['fee_checks']['EURUSD']['status'], 'BLOCKED')

    def test_fee_currency_diagnostic_does_not_convert_or_guess(self):
        with patch.dict(os.environ, MT5_COSTS_CURRENCY='VND', MT5_ESTIMATED_COSTS_PER_LOT_EURUSD='0'):
            self.fake.account.currency = 'VNC'
            poll = self.service.poll_state(['EURUSD'])['symbols']['EURUSD']
            self.assertTrue(poll['ok'])
            self.assertEqual(poll['fee_check']['status'], 'BLOCKED')
            self.assertIn('Desk=VND, MT5=VNC', poll['fee_check']['reason'])
            self.assertNotIn('private', self.service.fee_check('EURUSD', 'private')['reason'].lower())
            ask = self.fake.ticks['EURUSD'].ask
            self.assertEqual(self.service.position_size('EURUSD', 'buy', ask, ask-.002)['decision'], 'HOLD')
            for unit in ('VND', 'VNC'):
                self.fake.account.currency = unit
                with patch.dict(os.environ, MT5_COSTS_CURRENCY=unit):
                    self.assertTrue(self.service.poll_state(['EURUSD'])['symbols']['EURUSD']['ok'])
                    self.assertEqual(self.service.position_size('EURUSD', 'buy', ask, ask-.002)['decision'],
                                     'RISK_APPROVED')

    def test_exact_suffix_and_currency(self):
        with patch.dict(os.environ, MT5_ALLOWED_SYMBOLS='EURUSDc,XAUUSDc,BTCUSDm', MT5_COSTS_CURRENCY='USC',
                        MT5_ESTIMATED_COSTS_PER_LOT_XAUUSDC='11', MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDC='9'):
            self.assertEqual(self.service.fee_check('EURUSDc', 'USC')['status'], 'OK')
            self.assertEqual(self.service.fee_check('XAUUSDc', 'USC')['status'], 'OK')
            self.assertEqual(self.service.fee_check('XAUUSDc', 'USD')['status'], 'BLOCKED')
            btc = self.service.fee_check('BTCUSDm', 'USC')
            self.assertEqual(btc['status'], 'BLOCKED')
            self.assertEqual(btc['setting'], 'MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDM')
