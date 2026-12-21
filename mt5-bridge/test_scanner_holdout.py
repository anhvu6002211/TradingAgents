"""Synthetic holdout validation. No history downloads or Desk dependencies."""
from contextlib import redirect_stderr
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from market_analysis.quality import InvalidData, PERIODS, utc
import scanner_holdout as h


class ProtocolTests(unittest.TestCase):
    def manifest(self):
        return {'source': 'MT5_READONLY', 'start_utc': utc(h.BEGIN), 'end_utc': utc(h.END),
                'offset_seconds': 0, 'requested': list(h.NAMES), 'unavailable': [],
                'series': dict.fromkeys(h.NAMES)}

    def test_plan_and_export_guards(self):
        plan = h.plan()
        self.assertEqual(len(plan['symbols']), 29)
        self.assertEqual(plan['score_start_utc'], '2026-05-01T00:00:00Z')
        self.assertEqual(plan['end_exclusive_utc'], '2026-11-01T00:00:00Z')
        self.assertLess(h.END, h.SEEN)
        self.assertEqual(plan['lock_sha256'], h.plan()['lock_sha256'])
        h.validate_manifest(self.manifest())
        for change in (dict(source='SIMULATED'), dict(start_utc=utc(h.SEEN)), dict(end_utc=utc(h.SEEN)),
                       dict(offset_seconds=3600), dict(series={}), dict(unavailable=['EURUSDc'])):
            with self.assertRaises(InvalidData):
                h.validate_manifest(self.manifest() | change)

    def test_lock_precedes_input_read(self):
        with patch.object(h, 'evaluate') as run, redirect_stderr(StringIO()), self.assertRaises(SystemExit):
            h.main(['--run', 'not-used', '--lock', 'wrong'])
        run.assert_not_called()

    def test_predeclared_calendar(self):
        self.assertEqual(h.calendar('BTCUSDc'), {'H1': [], 'H4': []})
        fx, metal = h.calendar('EURUSDc'), h.calendar('XAUUSDc')
        self.assertEqual(fx['H1'][0], ['2026-04-17T21:00:00Z', '2026-04-19T21:00:00Z'])
        self.assertEqual(metal['H1'][0][1], '2026-04-19T22:00:00Z')
        self.assertEqual(metal['H1'][1], ['2026-04-20T21:00:00Z', '2026-04-20T22:00:00Z'])
        self.assertEqual(metal['H4'], fx['H4'])
        self.assertNotIn('M15', fx)

    def test_spreads_stop_strictly_before_scoring(self):
        times = [h.START + 900 * i for i in range(-100, 2)]
        bars = {t: (None, 8 if t < h.START else 999) for t in times}
        config = {'suffix': 'c', 'symbols': {'EURUSDc': {}}}
        medians = h.calibrate({'EURUSDc': {'M15': (times, bars)}}, config)
        self.assertEqual(config['symbols']['EURUSDc']['max_spread'], 8)
        for factor, expected in [(0.25, 2), (0, 0), (1, 8)]:
            self.assertEqual(h.scenario(config, medians, factor)['symbols']['EURUSDc']['fee_points'], expected)
        self.assertNotIn('fee_points', config['symbols']['EURUSDc'])

    def test_full_period_coverage_and_truncation(self):
        times = list(range(h.BEGIN + 900, h.END + 1, 900))
        series = {'count': len(times), 'first_open': utc(h.BEGIN), 'last_close': utc(h.END)}
        manifest = {'series': {'EURUSDc': {'M15': series}}}
        history = {'EURUSDc': {'M15': (times, {})}}
        self.assertEqual(h.coverage(history, manifest)['EURUSDc']['M15']['evaluation'], 184 * 96)
        del times[3000:3500]
        with self.assertRaisesRegex(InvalidData, 'MANIFEST'):
            h.coverage(history, manifest)
        series['count'] = len(times)
        with self.assertRaisesRegex(InvalidData, 'COVERAGE'):
            h.coverage(history, manifest)
        times.append(h.END + 900)
        with self.assertRaisesRegex(InvalidData, 'OUTSIDE'):
            h.coverage(history, manifest)

    def test_check_and_replay_on_condensed_synthetic_export(self):
        names = ('EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc', 'ETHUSDc', 'EURJPYc')
        start = h.BEGIN + 7 * h.DAY
        end = start + 8 * 3600
        with TemporaryDirectory() as tmp, patch.multiple(h, NAMES=names, START=start, END=end):
            root = Path(tmp)
            manifest = self.manifest()
            contract = dict(point=0.01, trade_tick_size=0.01, volume_min=0.01, fee_points=999)
            specs = {'suffix': 'c', 'symbols': dict.fromkeys(names, contract)}
            with (root / 'bars.jsonl').open('w', encoding='utf-8') as out:
                for name in names:
                    manifest['series'][name] = {}
                    for tf, period in PERIODS.items():
                        times = range(h.BEGIN, end, period)
                        manifest['series'][name][tf] = dict(count=len(times), first_open=utc(h.BEGIN), last_close=utc(end))
                        for t in times:
                            row = dict(symbol=name, timeframe=tf, time_utc=utc(t), open=1, close=1,
                                       high=1, low=1, tick_volume=100, spread_points=4)
                            out.write(json.dumps(row) + '\n')
            for name, value in [('manifest', manifest), ('specs', specs)]:
                (root / (name + '.json')).write_text(json.dumps(value), encoding='utf-8')
            with patch.object(h, 'replay', wraps=h.replay) as replay:
                check = h.evaluate(root, h.plan(), False)
                replay.assert_not_called()
                result = h.evaluate(root, h.plan(), True)
                self.assertEqual(replay.call_count, 3)
                self.assertEqual([c.args[1]['symbols']['EURUSDc']['fee_points'] for c in replay.call_args_list], [1, 0, 4])
            self.assertEqual(check['bars_sha256'], result['bars_sha256'])
            models = result['scenarios']['primary_25']['models']
            self.assertEqual(models['V3']['coverage']['scheduled'], 32)
            self.assertEqual(models['V1']['horizons']['8h']['wide']['status'], 'INSUFFICIENT')
