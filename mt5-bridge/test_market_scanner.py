"""Synthetic inputs only. No account data or integration prerequisites."""
from contextlib import redirect_stdout
from copy import deepcopy
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from market_analysis.quality import InvalidData, timestamp, utc
from market_analysis.scanner import FX, UNIVERSE, replay_schedule, scan
from scanner_demo import demo, END
from scan_market import main


class ScannerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.batch = demo()

    def single(self):
        return {**self.batch, 'markets': [deepcopy(self.batch['markets'][0])]}

    def test_universe_and_score(self):
        r = scan(self.batch)
        self.assertEqual((len(FX), len(set(UNIVERSE)), len(r['rows'])), (28, 32, 32))
        self.assertEqual((len(r['top5']), len(r['shortlist'])), (5, 3))
        self.assertTrue(set(r['shortlist']) <= set(r['top5']))
        for row in r['rows']:
            if row['score'] is not None:
                self.assertEqual(row['score'], sum(row['points'].values()))
                self.assertTrue(0 <= row['score'] <= 100)
        self.assertEqual(r['scope'], 'OFFLINE_WATCHLIST_ONLY')
        self.assertEqual(r, scan({**self.batch, 'markets': self.batch['markets'][::-1]}))

    def test_empty_and_unknown_symbols(self):
        batch = self.single()
        batch['markets'][0]['snapshot']['symbol'] = 'SOMETHING'
        r = scan(batch)
        self.assertEqual((r['status'], r['ignored_count'], len(r['missing'])), ('HOLD', 1, 32))
        self.assertEqual(scan({**batch, 'markets': []})['shortlist'], [])

    def test_suffix_and_duplicate_resolution(self):
        batch = self.single()
        del batch['suffix']
        self.assertEqual(scan(batch)['suffix'], 'c')
        batch['markets'].append({'snapshot': {'symbol': 'EURGBP.r'}})
        with self.assertRaisesRegex(InvalidData, 'AMBIGUOUS_SUFFIX'):
            scan(batch)
        batch['suffix'] = 'c'
        self.assertEqual(scan(batch)['ignored_count'], 1)
        batch['markets'].append(batch['markets'][0])
        r = scan(batch)
        self.assertEqual(r['rows'][0]['reason'], 'DUPLICATE')
        self.assertEqual(r['status'], 'HOLD')

    def test_currency_sign_and_coverage(self):
        r = scan(self.single())
        self.assertGreater(r['strength']['EUR']['bps'], 0)
        self.assertEqual(r['strength']['GBP']['bps'], -r['strength']['EUR']['bps'])
        self.assertIsNone(r['strength']['JPY']['bps'])
        self.assertEqual(r['rows'][0]['points']['strength'], 5)

    def test_correlated_peers_not_forced_to_three(self):
        batch = {**self.batch, 'markets': self.batch['markets'][:2]}
        r = scan(batch)
        self.assertEqual(len(r['shortlist']), 1)
        self.assertEqual(r['rows'][1]['reason'], 'CORRELATED')
        self.assertEqual(r['rows'][1]['peer'], r['shortlist'][0])

    def test_screening_rejections(self):
        for path, value, reason in [
            ('session_open', 1, 'SESSION_CLOSED_OR_UNKNOWN'),
            ('max_volume', 0.001, 'MIN_VOLUME'), ('fee_points', 30, 'LOW_NET_RR'),
            ('fee_points', float('nan'), 'INVALID_NUMBER'),
            ('snapshot.analysis_allowed', False, 'UPSTREAM_HOLD'),
            ('snapshot.specs.name', 'EURUSDc', 'MISMATCHED_SYMBOL'),
            ('snapshot.tick.time_utc', utc(END - 31), 'INVALID_TICK_TIME'),
            ('snapshot.tick.time_utc', utc(END + 1), 'INVALID_TICK_TIME'),
            ('snapshot.as_of_utc', utc(END + 1), 'STALE_OR_FUTURE_SNAPSHOT'),
            ('snapshot.limits_points.max_spread', 0, 'SPREAD_LIMIT'),
            ('snapshot.timeframes.H4.quality.valid', False, 'UPSTREAM_QUALITY'),
        ]:
            with self.subTest(path=path, value=value):
                batch = self.single()
                parent = batch['markets'][0]
                *keys, key = path.split('.')
                for part in keys:
                    parent = parent[part]
                parent[key] = value
                report = scan(batch)
                self.assertEqual(report['rows'][0]['reason'], reason)
                self.assertEqual(report['status'], 'HOLD')

    def test_missing_fees_not_assumed_free(self):
        batch = self.single()
        del batch['markets'][0]['fee_points']
        r = scan(batch)
        self.assertEqual(r['rows'][0]['reason'], 'MISSING_COST')
        self.assertTrue(all(not s['pairs'] for s in r['strength'].values()))

    def test_weekend_requires_exact_closed_interval(self):
        batch = self.single()
        market = batch['markets'][0]
        bars = market['snapshot']['timeframes']['H4']['rows']
        end = bars[8][0]
        for bar in bars[:8]:
            bar[0] = utc(timestamp(bar[0]) - 48 * 3600)
        self.assertEqual(scan(batch)['rows'][0]['reason'], 'GAP_H4')
        market['closed_intervals'] = {'H4': [[utc(timestamp(end) - 48 * 3600), end]]}
        self.assertEqual(scan(batch)['status'], 'WATCHLIST')

    def test_no_forming_or_stale_bars(self):
        for offset, reason in [(900, 'UNALIGNED_OR_FORMING'), (-900, 'STALE_BARS')]:
            batch = self.single()
            rows = batch['markets'][0]['snapshot']['timeframes']['M15']['rows']
            for row in rows:
                row[0] = utc(timestamp(row[0]) + offset)
            self.assertEqual(scan(batch)['rows'][0]['reason'], reason)

    def test_private_input_not_forwarded(self):
        batch = self.single()
        batch['markets'][0]['snapshot']['extra'] = 'IGNORE_ME'
        output = json.dumps(scan(batch), allow_nan=False)
        for field in ('IGNORE_ME', 'trigger', 'stop_loss', 'order_send', 'analysis_allowed'):
            self.assertNotIn(field, output)

    def test_replay_cadence_h1_m15_and_no_duplicate(self):
        passes = list(replay_schedule(demo(i) for i in (-65, -62, -55, -5, 0, 10, 11)))
        self.assertEqual([r['pass'] for r in passes], ['BROAD', 'PRIORITY', 'BROAD', 'BROAD', 'PRIORITY'])
        self.assertEqual(len(passes[1]['rows']), 5)
        self.assertEqual(passes[1]['strength_utc'], passes[0]['cutoff_utc'])
        self.assertEqual([r['new_m15_close'] for r in passes if r['confirmed_watch']], [utc(END)])
        self.assertEqual(passes[0]['rows'][0]['closed_utc']['H1'], utc(END - 3600))
        self.assertEqual(passes[-1]['rows'][0]['closed_utc']['H1'], utc(END))

    def test_delayed_close_requires_data(self):
        missing = {**self.batch, 'markets': []}
        before, boundary, arrival = replay_schedule([demo(-10), missing, demo(10)])
        self.assertFalse(before['confirmed_watch'])
        self.assertEqual(boundary['status'], 'HOLD')
        self.assertIsNone(boundary['new_m15_close'])
        self.assertTrue(arrival['confirmed_watch'])

    def test_no_stale_priority_carry(self):
        empty = {**self.batch, 'markets': [], 'cutoff_utc': utc(END + 10)}
        broad, check = replay_schedule([self.batch, empty])
        self.assertEqual(check['missing'], broad['top5'])
        self.assertEqual(check['status'], 'HOLD')
        self.assertFalse(check['shortlist'])

    def test_replay_must_move_forward(self):
        with self.assertRaisesRegex(InvalidData, 'UNORDERED_REPLAY'):
            list(replay_schedule([self.batch, self.batch]))

    def test_jsonl_cli(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'demo.jsonl'
            path.write_text('\n'.join(json.dumps(b) for b in (demo(-10), self.batch)), encoding='utf-8')
            with redirect_stdout(io.StringIO()) as output:
                main(['--input', str(path), '--auto', '--json'])
            first, second = map(json.loads, output.getvalue().splitlines())
            self.assertEqual(first['source'], 'REPLAY')
            self.assertFalse(first['confirmed_watch'])
            self.assertTrue(second['confirmed_watch'])


if __name__ == '__main__':
    unittest.main()
