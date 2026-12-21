"""Synthetic-only regression tests for exploratory scanner replay."""
from types import SimpleNamespace
import unittest

from market_analysis.quality import InvalidData, utc
from scanner_demo import END
from scanner_oos import evaluate, load_history, _outcome
from scanner_variants import compare, observations, _rank, structural_rr, Sample
from test_scanner_oos import fixture, EXTRA


class VariantTests(unittest.TestCase):
    def setUp(self):
        rows, self.config = fixture()
        self.history = load_history(rows, self.config)

    def test_control_matches_original_even_when_there_are_candidates(self):
        control = evaluate(self.history, self.config, utc(END))['oos']
        models = compare(self.history, self.config, utc(END))['models']
        for group in ('five', 'wide', 'extra_when_five_hold'):
            for k, v in control[group].items():
                self.assertEqual(models['V1'][group][k], v, (group, k))
        sample = models['V2']['wide']
        self.assertEqual((sample['selected'], sample['overlap'], sample['scored'], sample['unknown']),
                         (17, 12, 4, 1))
        self.assertEqual(models['V2']['extra_when_five_hold']['events'], sample['events'])

    def test_partial_legacy_cannot_count_as_extra(self):
        times, bars = self.history['BTCUSDc']['M15']
        times.remove(END)
        del bars[END]
        models = compare(self.history, self.config, utc(END))['models']
        self.assertGreater(models['V2']['coverage']['partial_five'], 0)
        self.assertEqual(models['V2']['wide']['events'][0]['time'], utc(END))
        self.assertNotIn(utc(END), [e['time'] for e in models['V2']['extra_when_five_hold']['events']])
        self.assertLess(models['V2_strict']['wide']['windows'], models['V2']['wide']['windows'])

    def test_future_close_cannot_change_selections(self):
        def decisions():
            available, _ = observations(self.history, self.config, END)
            return [_rank(available, k) for k in ('V2', 'V3', 'V4', 'V5')]
        before = decisions()
        self.assertTrue(before[1])
        self.history[EXTRA]['M15'][1][END + 900][0][4] = 900
        self.assertEqual(before, decisions())

    def test_direction_is_explicit_when_h1_unclear(self):
        row = {'symbol': EXTRA, 'regime': {'H1': 'UNCLEAR'}}
        with self.assertRaises(InvalidData):
            _outcome(self.history, self.config, row, END)
        for side in (-1, 1):
            hit, _ = _outcome(self.history, self.config, row, END, direction=side)
            self.assertEqual(hit, side == 1)

    def test_overlap_across_symbols(self):
        stats = Sample()
        self.assertTrue(stats.record(END, {'symbol': EXTRA, 'side': 1}, self.history, self.config))
        self.assertFalse(stats.record(END + 2700, {'symbol': 'GBPUSDc', 'side': -1}, self.history, self.config))
        self.assertTrue(stats.record(END + 3600, {'symbol': 'GBPUSDc', 'side': -1}, self.history, self.config))
        self.assertEqual(stats.summary()['overlap'], 1)

    def test_structural_pivot_needs_two_closed_neighbors_for_both_sides(self):
        def candle(high, low):
            return SimpleNamespace(high=high, low=low, close=100)
        h1 = [candle(101, 99) for _ in range(32)]
        m15 = [candle(100.2, 99.8) for _ in range(32)]
        h1[-2] = candle(103, 97)
        for side in (-1, 1):
            self.assertIsNone(structural_rr(h1, m15, side, 0.01, 0))
            closed = h1 + [candle(101, 99)]
            rr = structural_rr(closed, m15, side, 0.01, 0)
            self.assertGreater(rr, 0)
            self.assertLess(structural_rr(closed, m15, side, 0.01, 0.1), rr)

    def test_invalid_split(self):
        with self.assertRaises(InvalidData):
            compare(self.history, self.config, utc(END + 1))


if __name__ == '__main__':
    unittest.main()
