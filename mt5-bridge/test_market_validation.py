"""Synthetic offline tests for OOS validation. No terminal, network or real market data."""
import json
import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from market_analysis.quality import Bar, InvalidData
from market_analysis.replay import replay
from market_analysis.validation import validate_series, _session

START = 1_800_000_000  # 08:00 UTC, aligned to M15
FORBIDDEN = {'buy', 'sell', 'pnl', 'profit', 'order', 'orders', 'lot', 'ticket', 'stop_loss', 'take_profit'}


def synthetic(seed, count=400, base=10000):
    rng = random.Random(seed)
    rows, close = [], base
    for i in range(count):
        open_ = close
        close = max(1000, open_ + rng.randint(-15, 15))
        high = max(open_, close) + rng.randint(0, 5)
        low = min(open_, close) - rng.randint(0, 5)
        rows.append(Bar(START + i * 900, open_ / 100, high / 100, low / 100, close / 100,
                        rng.randint(50, 500)))
    return tuple(rows)


def _keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            yield str(key)
            yield from _keys(item)
    elif isinstance(value, list):
        for item in value:
            yield from _keys(item)


class ValidationTests(unittest.TestCase):
    def setUp(self):
        self.data = {'EURUSDc': synthetic(1), 'XAUUSDc': synthetic(2, base=200000)}
        self.ticks = {'EURUSDc': 0.01, 'XAUUSDc': 0.01}

    def run_validation(self, data=None, **kwargs):
        return validate_series(data or self.data, tick_size_by_symbol=self.ticks, **kwargs)

    def test_two_symbols_reported_with_split_counts(self):
        report = self.run_validation()
        self.assertEqual(sorted(report['symbols']), ['EURUSDc', 'XAUUSDc'])
        for symbol, body in report['symbols'].items():
            self.assertEqual(body['train_bars'] + body['oos_bars'], 400)
            self.assertEqual(body['train_bars'], int(400 * 0.7))
            self.assertIn('in_sample', body)
            self.assertIn('out_of_sample', body)

    def test_train_and_oos_are_separated(self):
        base = self.run_validation(self.data)
        changed = dict(self.data)
        rows = list(self.data['EURUSDc'])
        last = rows[-1]
        rows[-1] = Bar(last.time, last.open, last.high + 1, last.low, last.close, last.ticks)
        changed['EURUSDc'] = tuple(rows)
        after = self.run_validation(changed)
        self.assertEqual(base['symbols']['EURUSDc']['in_sample'],
                         after['symbols']['EURUSDc']['in_sample'])
        self.assertEqual(base['symbols']['XAUUSDc']['in_sample'],
                         after['symbols']['XAUUSDc']['in_sample'])

    def test_duplicate_or_backwards_split_is_rejected(self):
        rows = self.data['EURUSDc']
        # Each half is internally ordered; only the 70/30 boundary is wrong.
        for start in (279, 0):
            with self.subTest(start=start), self.assertRaisesRegex(InvalidData, '^UNORDERED_OR_OVERLAPPING$'):
                self.run_validation({**self.data, 'EURUSDc': rows[:280] + rows[start:start + 120]})

    def test_gap_between_samples_is_allowed(self):
        rows = synthetic(1, count=401)
        report = self.run_validation({**self.data, 'EURUSDc': rows[:280] + rows[281:]})
        out = report['symbols']['EURUSDc']['out_of_sample']
        self.assertEqual((out['evaluated'], out['skipped_gaps']), (14, 0))

    def test_session_buckets_sum_to_oos_checkpoints(self):
        report = self.run_validation()
        for body in report['symbols'].values():
            oos = body['out_of_sample']
            sessions = oos['sessions']
            self.assertEqual(set(sessions), {'ASIA', 'LONDON', 'NEW_YORK', 'OFF_HOURS'})
            self.assertEqual(sum(s['checkpoints'] for s in sessions.values()), oos['evaluated'])
            self.assertEqual(sum(s['direction']['scored'] for s in sessions.values()),
                             oos['direction']['scored'])

    def test_session_boundaries_utc(self):
        self.assertEqual(_session(0), 'ASIA')
        self.assertEqual(_session(8 * 3600), 'LONDON')
        self.assertEqual(_session(13 * 3600), 'NEW_YORK')
        self.assertEqual(_session(21 * 3600), 'OFF_HOURS')
        self.assertEqual(_session(23 * 3600 + 3599), 'OFF_HOURS')

    def test_deterministic_output(self):
        first = json.dumps(self.run_validation(), sort_keys=True, allow_nan=False)
        second = json.dumps(self.run_validation(), sort_keys=True, allow_nan=False)
        self.assertEqual(first, second)

    def test_no_lookahead_future_mutation_only_changes_later_scores(self):
        rows = self.data['EURUSDc']
        oos = rows[200:]
        mutate = 123  # 67 + 4*14: this bar is the target of one checkpoint
        changed = list(oos)
        bar = changed[mutate]
        close = bar.close + 0.50
        changed[mutate] = Bar(bar.time, bar.open, max(bar.high, close), bar.low, close, bar.ticks)
        base = replay(oos, tick_size=0.01, history_bars=64, horizon_bars=4, step_bars=4)['checkpoints']
        other = replay(tuple(changed), tick_size=0.01, history_bars=64, horizon_bars=4,
                       step_bars=4)['checkpoints']
        self.assertEqual(len(base), len(other))
        touched = 0
        for index, (a, b) in enumerate(zip(base, other)):
            target = 64 + index * 4 + 3  # last bar of this checkpoint's horizon window
            if target < mutate:
                self.assertEqual(a, b)
            else:
                touched += int(a != b)
        self.assertGreater(touched, 0)

    def test_insufficient_oos_rejected(self):
        short = {'EURUSDc': synthetic(3, count=120)}
        with self.assertRaisesRegex(InvalidData, '^INSUFFICIENT_OOS$'):
            validate_series(short, tick_size_by_symbol={'EURUSDc': 0.01})

    def test_invalid_parameters_rejected_with_constant_reasons(self):
        cases = [
            ({'train_ratio': 0.0}, 'INVALID_SPLIT_RATIO'),
            ({'train_ratio': 1.0}, 'INVALID_SPLIT_RATIO'),
            ({'train_ratio': 1.5}, 'INVALID_SPLIT_RATIO'),
            ({'train_ratio': True}, 'INVALID_SPLIT_RATIO'),
            ({'history_bars': 10}, 'INVALID_REPLAY_PARAMETERS'),
            ({'horizon_bars': 0}, 'INVALID_REPLAY_PARAMETERS'),
            ({'step_bars': 0}, 'INVALID_REPLAY_PARAMETERS'),
        ]
        for kwargs, reason in cases:
            with self.subTest(kwargs=kwargs):
                with self.assertRaisesRegex(InvalidData, '^' + reason + '$'):
                    self.run_validation(**kwargs)

    def test_invalid_symbols_rejected(self):
        with self.assertRaisesRegex(InvalidData, '^SYMBOL_MISMATCH$'):
            validate_series(self.data, tick_size_by_symbol={'EURUSDc': 0.01})
        with self.assertRaisesRegex(InvalidData, '^INVALID_SYMBOLS$'):
            validate_series({}, tick_size_by_symbol={})
        bad = {'bad symbol!': synthetic(4)}
        with self.assertRaisesRegex(InvalidData, '^INVALID_SYMBOLS$'):
            validate_series(bad, tick_size_by_symbol={'bad symbol!': 0.01})

    def test_bad_bar_data_propagates_constant_reason_only(self):
        rows = list(self.data['EURUSDc'])
        bad = rows[300]
        rows[300] = Bar(bad.time, bad.open, bad.low - 5, bad.low, bad.close, bad.ticks)
        data = {'EURUSDc': tuple(rows)}
        with self.assertRaises(InvalidData) as ctx:
            validate_series(data, tick_size_by_symbol={'EURUSDc': 0.01})
        self.assertIn(str(ctx.exception), {'INVALID_OHLC', 'INVALID_REPLAY_DATA',
                                           'UNORDERED_OR_OVERLAPPING', 'INVALID_M15_TIME'})

    def test_json_safe_and_no_trading_fields(self):
        report = self.run_validation()
        json.dumps(report, allow_nan=False)
        keys = {key.lower() for key in _keys(report)}
        self.assertFalse(keys & FORBIDDEN, keys & FORBIDDEN)
        self.assertFalse({'observation', 'outcome', 'at_utc'} & keys)


if __name__ == '__main__':
    unittest.main()
