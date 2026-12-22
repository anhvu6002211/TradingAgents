"""Synthetic tests only, exercising the read facade without a terminal."""
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from market_analysis.quality import timestamp, utc
from readonly_guard import ReadOnlyMt5
from scanner_demo import END, demo
import scanner_shadow as shadow


class Source:
    TIMEFRAME_H1 = 'H1'
    TIMEFRAME_H4 = 'H4'
    TIMEFRAME_M15 = 'M15'

    def __init__(self):
        self.snaps = {m['snapshot']['symbol']: m['snapshot'] for m in demo()['markets']}
        self.stale = False
        self.seen = []

    def symbol_info(self, name):
        self.seen.append(name)
        return SimpleNamespace(**self.snaps[name]['specs'], trade_mode=4)

    def symbol_info_tick(self, name):
        q = self.snaps[name]['tick']
        return SimpleNamespace(bid=q['bid'], ask=q['ask'], time=END - (31 if self.stale else 0))

    def copy_rates_from_pos(self, name, tf, pos, count):
        rows = self.snaps[name]['timeframes'][tf]['rows']
        closed = [dict(time=int(timestamp(t)), open=o, high=h, low=l, close=c, spread=1,
                       tick_volume=v) for t, o, h, l, c, v in rows]
        return closed + [dict(closed[-1], time=END, high=9999)]


class ShadowTests(unittest.TestCase):
    def test_worker_reads_only_the_fixed_universe_and_ignores_forming_bars(self):
        src = Source()
        api = ReadOnlyMt5(src)
        self.assertEqual(set(shadow.NAMES), {s+'c' for s in shadow.LIMITS})
        data = shadow.observe(api, {'scan': True, 'quotes': []}, lambda: END)
        self.assertEqual(tuple(src.seen), shadow.NAMES)
        self.assertGreater(data['valid'], 0)
        self.assertLessEqual(len(data['rows']), 3)
        snap = shadow.snapshot(api, 'EURJPYc', END)['snapshot']
        for frame in snap['timeframes'].values():
            self.assertEqual(len(frame['rows']), 32)
            self.assertNotEqual(frame['rows'][-1][2], 9999)

    def test_v3_uses_only_extras_and_caps_three(self):
        markets = {m['snapshot']['symbol']: m for m in demo()['markets'] if m['snapshot']['symbol'] in shadow.NAMES}
        result = shadow.rank(markets, END)
        self.assertEqual(len(result['rows']), 3)
        for r in result['rows']:
            self.assertNotIn(r['symbol'], shadow.FIVE)
            q = markets[r['symbol']]['snapshot']['tick']
            self.assertEqual(r['entry'], q['ask' if r['side']==1 else 'bid'])

    def test_funnel_counts_are_monotonic(self):
        markets = {m['snapshot']['symbol']: m for m in demo()['markets'] if m['snapshot']['symbol'] in shadow.NAMES}
        result = shadow.rank(markets, END)
        f = result['funnel']
        self.assertEqual(set(f), {'extras', 'setup', 'score', 'shortlist'})
        self.assertGreaterEqual(f['extras'], f['setup'])
        self.assertGreaterEqual(f['setup'], f['score'])
        self.assertGreaterEqual(f['score'], f['shortlist'])
        self.assertEqual(f['shortlist'], len(result['rows']))
        self.assertLessEqual(f['extras'], result['valid'])

    def test_funnel_empty_markets(self):
        result = shadow.rank({}, END)
        self.assertEqual(result['valid'], 0)
        self.assertEqual(result['rows'], [])
        self.assertEqual(result['funnel'], {'extras': 0, 'setup': 0, 'score': 0, 'shortlist': 0})

    def test_quote_only_and_stale(self):
        src = Source()
        api = ReadOnlyMt5(src)
        request = {'scan': False, 'quotes': ['EURJPYc']}
        self.assertIn('EURJPYc', shadow.observe(api, request, lambda: END)['quotes'])
        self.assertEqual(src.seen, [])
        src.stale = True
        self.assertEqual(shadow.observe(api, request, lambda: END)['quotes'], {})
        self.assertEqual(shadow.observe(api, dict(request, scan=True), lambda: END)['rows'], [])

    def test_worker_refuses_unsafe_invocation_before_connection(self):
        with patch.object(shadow, '_connection') as connect, patch.dict(shadow.os.environ, {'MT5_TRADING_ENABLED':'1'}), \
             patch.object(shadow.sys, 'argv', ['scanner_shadow.py', '--shadow-readonly']):
            with self.assertRaises(shadow.InvalidData):
                shadow.main()
            connect.assert_not_called()

    def test_winter_h4_break_and_metal_sessions(self):
        cal = shadow.closures('XAGUSDc', END)
        self.assertIn(['2026-12-12T00:00:00Z','2026-12-13T20:00:00Z'], cal['H4'])
        self.assertIn(['2026-12-11T22:00:00Z','2026-12-13T23:00:00Z'], cal['H1'])
