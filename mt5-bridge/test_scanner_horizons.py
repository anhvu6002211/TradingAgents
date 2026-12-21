"""Synthetic-only checks of the frozen replay and cross-horizon sampling."""
import unittest

from market_analysis.quality import InvalidData, utc
from scanner_demo import END
from scanner_horizons import Sample, replay
from scanner_oos import HORIZON, STEP, _outcome, load_history
from scanner_variants import compare
from test_scanner_oos import EXTRA, fixture


class ReplayTests(unittest.TestCase):
    def setUp(self):
        rows, self.config = fixture()
        self.history = load_history(rows, self.config)
        self.end = END + 4 * HORIZON
        self.choice = {'symbol': EXTRA, 'side': 1}

    def test_one_hour_matches_prior_except_trailing_windows(self):
        previous = compare(self.history, self.config, utc(END))['models']
        models = replay(self.history, self.config, END, self.end)['models']
        self.assertEqual(set(models), {'V1', 'V3'})
        for name, scheduled in [('V1', 4), ('V3', 16)]:
            self.assertEqual(models[name]['coverage']['scheduled'], scheduled)
            groups = models[name]['horizons']['1h']
            for group, stats in groups.items():
                expected = [e for e in previous[name][group]['events'] if e['net_bp'] is not None]
                self.assertEqual(stats['events'], expected)
                self.assertEqual(stats['selected'], sum(stats[k] for k in ('purged', 'overlap', 'unknown', 'scored')))
            self.assertEqual(groups['wide']['scored'], 4)
            self.assertEqual(groups['extra_when_five_hold']['events'], groups['wide']['events'])
        v3 = models['V3']['horizons']
        self.assertEqual(v3['1h']['wide']['purged'], 3)
        self.assertEqual(v3['4h']['wide']['scored'], 1)
        self.assertEqual(v3['8h']['wide']['purged'], 16)
        self.assertIsNone(v3['8h']['wide']['mean_net_bp'])

    def test_outcome_horizon_side_and_entry_cost(self):
        bars = self.history[EXTRA]['M15'][1]
        for i in range(17, 33):
            bars[END + i * STEP] = ([None, 0, 0, 0, 1000 + i / 5, 1], 500)
        for hours in (1, 4, 8):
            for side in (-1, 1):
                hit, bp = _outcome(self.history, self.config, self.choice, END,
                                   horizon=hours * HORIZON, direction=side)
                self.assertEqual(hit, side == 1)
                self.assertAlmostEqual(bp, (side * hours * 0.8 - 0.015) * 10)
        del bars[END + 17 * STEP]
        self.assertIsNone(_outcome(self.history, self.config, self.choice, END,
                                   horizon=8 * HORIZON, direction=1))
        self.assertIsNotNone(_outcome(self.history, self.config, self.choice, END,
                                      horizon=4 * HORIZON, direction=1))

    def test_unknown_still_blocks_other_symbol_until_expiry(self):
        del self.history[EXTRA]['M15'][1][END + STEP]
        sample = Sample(4)
        other = {'symbol': 'GBPUSDc', 'side': -1}
        for t, choice in [(END, self.choice), (END + 3 * HORIZON, other), (self.end, other)]:
            sample.record(t, END + 8 * HORIZON, choice, self.history, self.config)
        self.assertEqual(sample.stats['unknown'], 2)
        self.assertEqual(sample.stats['overlap'], 1)

    def test_missing_legacy_skips_control_and_never_counts_as_hold(self):
        times, bars = self.history['BTCUSDc']['M15']
        times.remove(END)
        del bars[END]
        result = replay(self.history, self.config, END, self.end)['models']
        self.assertEqual(result['V1']['coverage']['skipped'], 4)
        self.assertEqual(result['V3']['coverage']['partial_five'], 16)
        sample = result['V3']['horizons']['1h']
        self.assertEqual(sample['wide']['scored'], 4)
        self.assertEqual(sample['extra_when_five_hold']['selected'], 0)

    def test_invalid_times(self):
        with self.assertRaises(InvalidData):
            replay(self.history, self.config, END + 1, self.end)
        for horizon in (0, -STEP, STEP - 1):
            with self.assertRaises(InvalidData):
                _outcome(self.history, self.config, self.choice, END, direction=1, horizon=horizon)
