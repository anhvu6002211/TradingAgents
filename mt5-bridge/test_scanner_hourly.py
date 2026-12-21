"""Synthetic replay only. No terminal or Desk connection."""
import unittest
from market_analysis.quality import InvalidData, utc
from scanner_demo import END, demo
from scanner_hourly import FIVE, NAMES, hourly


def batch(offset=0):
    at = END + offset
    data = demo(offset)
    data['desk_markets'] = [dict(symbol=s, running=False, failed=False, completed=8, total=8,
                                 analyzedH1Close=utc(at // 3600 * 3600),
                                 result=dict(at=utc(at), duplicate=False, final='HOLD', displayStatus='HOLD'))
                            for s in sorted(FIVE)]
    return data


class HourlyScannerTests(unittest.TestCase):
    def test_only_extras_and_once_per_closed_hour(self):
        results = list(hourly([batch(), batch(30), batch(3600)]))
        self.assertEqual([r['h1_close_utc'] for r in results], [utc(END), utc(END + 3600)])
        for r in results:
            self.assertEqual(r['scope'], 'OFFLINE_WATCHLIST_ONLY')
            self.assertEqual({row['symbol'] for row in r['rows']}, set(NAMES) - FIVE)
            self.assertLessEqual(len(r['shortlist']), 3)
        self.assertTrue(results[0]['shortlist'])

    def test_wait_for_completed_same_hour_five(self):
        data = batch()
        rows = data['desk_markets']
        for change in (dict(completed=7), dict(failed=True), dict(running=True), dict(feeIssue='unavailable'),
                       dict(dataIssue='missing'), dict(analyzedH1Close=utc(END-3600)), dict(symbol=rows[1]['symbol'])):
            self.assertEqual(list(hourly([dict(data, desk_markets=[rows[0] | change, *rows[1:]])])), [])
        for change in (dict(displayStatus='BLOCKED'), dict(displayStatus='DATA_HOLD'), dict(final='BUY'),
                       dict(duplicate=True), dict(at=utc(END+1))):
            first = dict(rows[0], result=rows[0]['result'] | change)
            self.assertEqual(list(hourly([dict(data, desk_markets=[first, *rows[1:]])])), [])
        incomplete = dict(data, desk_markets=rows[:-1])
        self.assertEqual(len(list(hourly([incomplete, batch(15)]))), 1)

    def test_no_backfill_or_invented_hold(self):
        data = batch()
        self.assertEqual(list(hourly([dict(data, markets=[])])), [])
        with self.assertRaisesRegex(InvalidData, 'UNORDERED_REPLAY'):
            list(hourly([data, data]))
