"""Offline OOS invariants, exclusively synthetic bars."""
from contextlib import redirect_stdout, redirect_stderr
import csv
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from market_analysis.quality import InvalidData, PERIODS, utc
from scanner_demo import END
from scanner_oos import LEGACY, evaluate, load_history, main, select


EXTRA = 'EURJPYc'


def fixture():
    specs = {}
    rows = []
    for root in (*LEGACY, 'EURJPY'):
        name = root + 'c'
        specs[name] = dict(point=0.01, trade_tick_size=0.01, volume_min=0.01,
                           max_volume=0.05, max_spread=5, fee_points=0.5)
        for tf, period in PERIODS.items():
            for i in range(-40, 14400 // period):
                t = END + i * period
                price = 1000 + (t - END) // 900 * 0.20
                close = price + 0.20 * (period // 900)
                rows.append(dict(symbol=name, timeframe=tf, time_utc=utc(t), open=round(price, 2),
                                 low=round(price - 0.03, 2), high=round(close + 0.03, 2),
                                 close=round(close, 2), tick_volume=100,
                                 spread_points=1 if name == EXTRA else 10))
    return rows, {'suffix': 'c', 'symbols': specs}


class HistoricalScannerTests(unittest.TestCase):
    def setUp(self):
        self.rows, self.specs = fixture()
        self.history = load_history(self.rows, self.specs)

    def test_purge_and_incremental_watch(self):
        report = evaluate(self.history, self.specs, utc(END))
        self.assertEqual(report['purged'], 1)
        self.assertEqual(report['before']['wide']['scored'], 1)
        self.assertEqual(report['oos']['five']['hold'], 5)
        stats = report['oos']['extra_when_five_hold']
        self.assertEqual(stats, report['oos']['wide'])
        self.assertEqual((stats['selected'], stats['unknown'], stats['scored']), (5, 1, 4))
        self.assertEqual((stats['direction_hits'], stats['net_positive']), (4, 4))
        self.assertEqual(stats['status'], 'INSUFFICIENT')
        expected = sum(10000 * (0.8 - 0.015) / (1000 + i * 0.8) for i in range(4)) / 4
        self.assertAlmostEqual(stats['mean_net_bp'], expected, places=5)

    def test_future_change_cannot_affect_rank(self):
        decision, reason = select(self.history, self.specs, END)
        self.assertIsNone(reason)
        self.assertEqual(decision['wide']['shortlist'], [EXTRA])
        for tf in PERIODS:
            target = self.history[EXTRA][tf][1][END + 3600 if tf != 'H4' else END + 14400][0]
            target[3] = target[4] = 999.90
        self.assertEqual(select(self.history, self.specs, END)[0], decision)
        stats = evaluate(self.history, self.specs, utc(END))['oos']['wide']
        self.assertLess(stats['direction_hits'], stats['scored'])

    def test_gap_in_target_is_unknown_not_a_loss(self):
        times, bars = self.history[EXTRA]['M15']
        del bars[END + 900]
        times.remove(END + 900)
        result = evaluate(self.history, self.specs, utc(END))['oos']
        self.assertEqual(result['wide']['unknown'], 1)
        self.assertEqual(result['wide']['scored'], 0)
        self.assertEqual(result['wide']['net_positive_rate'], None)
        self.assertTrue(result['skipped'])

    def test_missing_current_data_not_a_hold(self):
        times, bars = self.history['BTCUSDc']['M15']
        times.remove(END)
        del bars[END]
        result = evaluate(self.history, self.specs, utc(END))['oos']
        self.assertEqual(result['skipped']['INCOMPLETE_HISTORY'], 1)
        self.assertEqual(result['five']['windows'], result['wide']['windows'])

    def test_long_calendar_scoped_to_history_window(self):
        times, bars = self.history[EXTRA]['H4']
        boundary = times[-10]
        for i, t in enumerate(times):
            if t > boundary:
                break
            times[i] = t - 172800
            bar, spread = bars.pop(t)
            bar[0] = utc(times[i] - 14400)
            bars[times[i]] = bar, spread
        self.assertEqual(select(self.history, self.specs, END)[1], 'GAP_H4')
        intervals = [[utc(boundary - 172800), utc(boundary)]]
        intervals.extend([utc(END + i * 86400), utc(END + i * 86400 + 14400)] for i in range(1, 50))
        self.specs['symbols'][EXTRA]['closed_intervals'] = {'H4': intervals}
        self.assertIsNone(select(self.history, self.specs, END)[1])

    def test_split_boundaries(self):
        for s in (END + 1, END - 86400, END + 14400):
            with self.assertRaises(InvalidData):
                evaluate(self.history, self.specs, utc(s))

    def test_reject_duplicate_and_missing_spread(self):
        with self.assertRaisesRegex(InvalidData, 'DUPLICATE_BAR'):
            load_history(self.rows + self.rows[:1], self.specs)
        self.rows[-1]['spread_points'] = None
        with self.assertRaises(InvalidData):
            load_history(self.rows, self.specs)

    def test_need_five_plus_extra(self):
        del self.specs['symbols'][EXTRA]
        with self.assertRaisesRegex(InvalidData, 'REQUIRE_LEGACY'):
            load_history(self.rows, self.specs)

    def test_cli_jsonl_and_csv(self):
        with TemporaryDirectory() as td:
            folder = Path(td)
            specs = folder / 'specs.json'
            specs.write_text(json.dumps(self.specs), encoding='utf-8')
            data = folder / 'bars.jsonl'
            data.write_text('\n'.join(map(json.dumps, self.rows)), encoding='utf-8')
            table = folder / 'bars.csv'
            with table.open('w', encoding='utf-8', newline='') as f:
                writer = csv.DictWriter(f, fieldnames=self.rows[0].keys())
                writer.writeheader()
                writer.writerows(self.rows)
            for path in (data, table):
                with redirect_stdout(io.StringIO()) as out:
                    main([str(path), '--specs', str(specs), '--split', utc(END)])
                self.assertEqual(json.loads(out.getvalue())['oos']['wide']['scored'], 4)
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                main([str(data), '--specs', str(specs)])


if __name__ == '__main__':
    unittest.main()
