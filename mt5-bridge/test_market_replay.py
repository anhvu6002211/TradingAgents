"""Deterministic walk-forward tests with synthetic M15 data only."""
import io
import json
import math
import sys
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parent))
from market_analysis import InvalidData, replay
from market_analysis.quality import Bar, utc
from replay_market import main, read_csv

START = 1_800_000_000


def series(count=76, drift=10):
    rows = []
    for i in range(count):
        price = 10000 + i * drift
        rows.append(Bar(START + i * 900, price / 100, (price + 2) / 100,
                        (price - 2) / 100, price / 100, 100))
    return tuple(rows)


class ReplayTests(unittest.TestCase):
    def test_up_and_down_exact_horizon_and_step(self):
        for drift, state in ((10, 'TRENDING_UP'), (-10, 'TRENDING_DOWN')):
            with self.subTest(state=state):
                out = replay(series(drift=drift), tick_size=0.01, step_bars=4)
                self.assertEqual(out['regime_counts'], {state: 3})
                self.assertEqual(out['direction']['hits'], 3)
                self.assertEqual(out['direction']['coverage'], 1)
                self.assertEqual(out['regime_stability']['hits'], 2)
                self.assertEqual(out['close_in_value_area']['hits'], 0)
                first, _, last = out['checkpoints']
                self.assertEqual(first['observation']['as_of_utc'], utc(START + 64 * 900))
                self.assertEqual(first['outcome']['change_ticks'], 4 * drift)
                self.assertEqual(last['outcome']['at_utc'], utc(START + 76 * 900))

    def test_future_changes_score_but_not_observation_or_bucket_width(self):
        bars = series(68)
        changed = bars[:-1] + (replace(bars[-1], high=10000, low=90, close=90, ticks=1000000),)
        a, b = [replay(rows, tick_size=0.01)['checkpoints'][0] for rows in (bars, changed)]
        self.assertEqual(a['observation'], b['observation'])
        self.assertTrue(a['outcome']['direction_hit'])
        self.assertFalse(b['outcome']['direction_hit'])

    def test_appending_history_preserves_all_existing_checkpoints(self):
        bars = series()
        prefix = replay(bars[:72], tick_size=0.01)['checkpoints']
        full = replay(bars, tick_size=0.01)['checkpoints']
        self.assertEqual(prefix, full[:len(prefix)])

    def test_range_scores_zone_but_not_direction(self):
        out = replay(series(drift=0), tick_size=0.01)
        self.assertEqual(out['regime_counts'], {'RANGING': 9})
        self.assertEqual(out['direction']['scored'], 0)
        self.assertIsNone(out['direction']['rate'])
        self.assertEqual(out['close_in_value_area']['rate'], 1)

    def test_zero_volume_is_not_a_zone_miss(self):
        bars = tuple(replace(row, ticks=0) for row in series(68))
        out = replay(bars, tick_size=0.01)
        self.assertEqual(out['zone_unavailable'], {'ZERO_TICK_VOLUME': 1})
        self.assertIsNone(out['close_in_value_area']['rate'])
        self.assertIsNone(out['regime_stability']['rate'])
        self.assertEqual(out['direction']['hits'], 1)

    def test_score_uses_the_whole_upper_bucket(self):
        bars = series(68, drift=0)
        history = tuple(replace(b, low=100, high=150, ticks=0) for b in bars[:63])
        history += (replace(bars[63], low=100, high=100, ticks=100),)
        for price, expected in ((100.01, True), (100.02, False)):
            target = replace(bars[-1], close=price)
            result = replay(history + bars[64:-1] + (target,), tick_size=0.01)
            point = result['checkpoints'][0]
            self.assertEqual(point['observation']['zone']['ticks_per_bucket'], 2)
            self.assertEqual(point['outcome']['close_in_value_area'], expected)

    def test_gaps_skip_whole_windows_and_break_stability_pairs(self):
        bars = series(137)
        out = replay(bars[:68] + bars[69:], tick_size=0.01)
        self.assertEqual((out['evaluated'], out['skipped_gaps']), (2, 67))
        self.assertEqual(out['regime_stability']['scored'], 0)
        with self.assertRaisesRegex(InvalidData, 'NO_CONTIGUOUS_WINDOWS'):
            replay(bars[:67] + bars[68:69], tick_size=0.01)

    def test_invalid_parameters_and_history(self):
        for opts in ({'tick_size': 0}, {'tick_size': math.nan}, {'history_bars': 31},
                     {'step_bars': True}, {'horizon_bars': 0}, {'step_bars': -1}):
            with self.subTest(opts=opts), self.assertRaises(InvalidData):
                replay(series(), **{'tick_size': 0.01, **opts})
        with self.assertRaisesRegex(InvalidData, 'INSUFFICIENT_HISTORY'):
            replay(series(67), tick_size=0.01)

    def test_invalid_bar_including_future_target(self):
        rows = series(68)
        for bad in ({'time': rows[-2].time}, {'time': rows[-1].time + 1}, {'low': 999},
                    {'ticks': False}, {'high': math.inf}, {'close': 106.701}):
            with self.subTest(bad=bad), self.assertRaises(InvalidData):
                replay(rows[:-1] + (replace(rows[-1], **bad),), tick_size=0.01)

    def test_local_csv_matches_summary_and_has_no_decisions(self):
        rows = series()
        csv = 'time_utc,open,high,low,close,tick_volume\n' + ''.join(
            f'{utc(b.time)},{b.open},{b.high},{b.low},{b.close},{b.ticks}\n' for b in rows)
        output = io.StringIO()
        with TemporaryDirectory() as folder, redirect_stdout(output):
            path = Path(folder) / 'synthetic.csv'
            path.write_text(csv, encoding='utf-8-sig')
            main([str(path), '--tick-size', '0.01', '--step', '4'])
        report = json.loads(output.getvalue())
        self.assertEqual(report, replay(rows, tick_size=0.01, step_bars=4, include_checkpoints=False))
        self.assertNotIn('checkpoints', report)
        self.assertFalse({'order', 'side', 'decision', 'profit'} & report.keys())
        json.dumps(report, allow_nan=False)

    def test_bad_csv_rejected_without_echoing_input(self):
        header = 'time_utc,open,high,low,close,tick_volume\n'
        with self.assertRaisesRegex(InvalidData, 'INVALID_CSV_COLUMNS'):
            read_csv(io.StringIO('time_utc,close\n'))
        with self.assertRaisesRegex(InvalidData, '^INVALID_CSV_ROW at line 2$'):
            read_csv(io.StringIO(header + 'invalid-date,1,1,1,1,10\n'))


if __name__ == '__main__':
    unittest.main()
