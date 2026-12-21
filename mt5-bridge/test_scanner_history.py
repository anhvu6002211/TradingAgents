"""Offline collector tests: all terminal access is replaced by in-memory data."""
from contextlib import redirect_stdout, redirect_stderr
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from market_analysis.quality import InvalidData, utc
from readonly_guard import ReadOnlyMt5
import scanner_history as sh


class HistoryTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'history'
        self.start = sh.DEMO_START
        self.env = {'MT5_LOGIN': '123', 'MT5_SERVER': 'TEST_ONLY', 'MT5_ALLOWED_SYMBOLS': 'EURUSDc,OTHER'}

    def cli(self, *args):
        with patch.object(sh, 'ROOT', self.root), redirect_stdout(io.StringIO()) as out:
            code = sh.main(list(args))
        self.assertEqual(code, 0)
        return json.loads(out.getvalue())

    def test_plan_never_connects_or_writes(self):
        with patch.dict(os.environ, self.env, clear=True), patch.object(sh, '_connection') as connect:
            plan = self.cli()
            self.assertEqual(plan['symbols'], ['EURUSDc'])
            self.assertFalse(plan['connected'])
            connect.assert_not_called()
            self.assertFalse(self.root.exists())

    def test_default_plan_reports_missing_suffix_and_no_pin_values(self):
        with patch.dict(os.environ, {'MT5_SERVER': 'PRIVATE_TEST'}, clear=True), \
                patch.object(sh.time, 'time', return_value=self.start + 3200):
            plan = self.cli()
        self.assertEqual(plan['start_utc'], utc(self.start - 30 * sh.DAY))
        self.assertEqual(plan['end_utc'], utc(self.start))
        self.assertEqual(plan['allowlist_source'], 'DEFAULT')
        self.assertEqual(len(plan['missing_legacy']), 5)
        self.assertEqual(plan['extra_count'], 0)
        self.assertIn('NO_SUFFIX_MATCH', plan['blockers'])
        self.assertIn('TRADING_OFF_NOT_CONFIRMED', plan['blockers'])
        self.assertIn('OFFSET_REQUIRED_OR_INVALID', plan['blockers'])
        self.assertNotIn('PRIVATE_TEST', json.dumps(plan))

    def test_pilot_demo_only(self):
        with patch.object(sh, '_connection') as connect:
            for args in ([], ['--collect-readonly']):
                with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    self.cli('--pilot-30d', *args)
            summary = self.cli('--demo', '--pilot-30d')
            connect.assert_not_called()
        self.assertEqual(summary['bars'], 22680)
        report = json.loads((self.root / summary['run'] / 'oos.json').read_text(encoding='utf-8'))
        self.assertEqual(report['split_utc'], utc(self.start + 21 * sh.DAY))
        # The final cutoff has a decision but no next hour of bars to score.
        wide = report['oos']['wide']
        self.assertEqual((wide['windows'], wide['scored'], wide['unknown']), (217, 216, 1))
        self.assertEqual(report['source'], 'SIMULATED')

    def test_demo_to_oos(self):
        with patch.object(sh, '_connection') as connect:
            summary = self.cli('--demo')
            connect.assert_not_called()
        folder = self.root / summary['run']
        self.assertEqual(summary['bars'], 6804)
        self.assertEqual(summary['symbols'], 6)
        self.assertEqual(summary['warnings'], [])
        self.assertTrue((folder / 'manifest.json').exists())
        data = json.loads((folder / 'oos.json').read_text(encoding='utf-8'))
        self.assertEqual(data['source'], 'SIMULATED')
        self.assertGreater(data['oos']['extra_when_five_hold']['scored'], 0)
        self.assertFalse(list(folder.glob('*.part')))

    def test_readonly_requires_positive_pins_and_trading_off(self):
        for env in ({}, {**self.env, 'MT5_TRADING_ENABLED': '1'},
                    {**self.env, 'MT5_TRADING_ENABLED': '0', 'MT5_READONLY_ACCOUNT': 'demo'}):
            with patch.dict(os.environ, env, clear=True), self.assertRaises(InvalidData):
                sh._connection()

    def test_prohibit_partial_flags_and_mixed_demo(self):
        for args in (['--collect'], ['--demo', '--collect-readonly'], ['--demo', '--offset-hours', '1']):
            with patch.object(sh, '_connection') as connect, redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.cli(*args)
            connect.assert_not_called()

    def series(self, times, offset=0, end=3600):
        rows = [dict(time=self.start + t + offset, open=10, high=12, low=9, close=c,
                     tick_volume=33, spread=1) for t, c in times]
        api = ReadOnlyMt5(SimpleNamespace(TIMEFRAME_M15=15, copy_rates_range=lambda *args: rows))
        buf = io.StringIO()
        report = sh._series(lambda: api, 'EURUSDc', 'M15', self.start, self.start + end, offset, buf)
        return report, [json.loads(line) for line in buf.getvalue().splitlines()]

    def test_offset_duplicates_gap_and_open_tail(self):
        report, rows = self.series([(0, 10), (0, 10), (1800, 11), (2700, 11)], 7200, 3000)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]['time_utc'], utc(self.start))
        self.assertEqual(report['duplicates'], 1)
        self.assertEqual(report['excluded_unclosed'], 1)
        self.assertEqual(report['gaps'], [[utc(self.start + 900), utc(self.start + 1800)]])

    def test_reject_bad_series(self):
        for rows in ([(0, 10), (0, 11)], [(900, 10), (0, 10)], [(3600, 10)], [(0, 20)], [(1, 10)]):
            with self.assertRaises(InvalidData):
                self.series(rows)

    def test_limits_not_exporting_extras(self):
        inputs = {'suffix': 'c', 'symbols': {'EURUSDc': {'fee_points': 0.3, 'max_volume': 0.01,
                                                        'max_spread': 10, 'extra': 'not-for-export'}}}
        cleaned = sh._limits(inputs, ['EURUSDc'], 'c')
        self.assertNotIn('extra', cleaned['EURUSDc'])
        with self.assertRaises(InvalidData):
            sh._limits(inputs, ['EURUSDc', 'BTCUSDc'], 'c')

    def fake_run(self, server, broken=False):
        fake = sh._Demo()
        fake.account_info = lambda: SimpleNamespace(server=server, login=123)
        if broken:
            fake.copy_rates_range = lambda *args: None
        api = ReadOnlyMt5(fake)
        with patch.dict(os.environ, self.env, clear=True), patch.object(sh, '_connection') as connect:
            conn = connect.return_value
            conn.ensure.return_value = api
            conn.reconnects = 0
            try:
                return self.cli('--collect-readonly', '--start', utc(self.start), '--end',
                                utc(self.start + 9 * sh.DAY), '--offset-hours', '0')
            finally:
                conn.shutdown.assert_called_once()

    def test_fake_connection_only_allowed_symbol_no_assumed_cost(self):
        summary = self.fake_run('TEST_ONLY')
        self.assertEqual(summary['symbols'], 1)
        self.assertEqual(summary['warnings'], ['MISSING_ASSUMPTIONS'])
        folder = self.root / summary['run']
        specs = json.loads((folder / 'specs.json').read_text(encoding='utf-8'))
        self.assertIsNone(specs['symbols']['EURUSDc']['fee_points'])
        self.assertNotIn('TEST_ONLY', (folder / 'manifest.json').read_text(encoding='utf-8'))
        self.assertFalse((folder / 'oos.json').exists())

    def test_wrong_pin_or_source_error_never_marks_complete(self):
        for server, broken in (('WRONG', False), ('TEST_ONLY', True)):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.fake_run(server, broken)
        self.assertFalse(list(self.root.rglob('manifest.json')))


if __name__ == '__main__':
    unittest.main()
