"""Synthetic tests for optional V3 diagnostics. No MT5 terminal is used."""
import json
import unittest
from unittest.mock import patch

from readonly_guard import ReadOnlyMt5
from scanner_demo import END
import scanner_intelligence as intel
import scanner_shadow as shadow
from test_scanner_shadow import Source


class IntelligenceTests(unittest.TestCase):
    def test_parity_with_v3_rank_and_observe(self):
        src = Source()
        api = ReadOnlyMt5(src)
        request = {'scan': True, 'quotes': ['EURJPYc', 'XAUUSDc']}
        v3 = shadow.observe(api, request, lambda: END)
        data = intel.observe(api, request, lambda: END)
        self.assertEqual({k: v for k, v in data.items() if k != 'diagnostics'}, v3)
        markets, failures = {}, {}
        for name in shadow.NAMES:
            try:
                markets[name] = shadow.snapshot(api, name, END)
            except shadow.InvalidData as exc:
                failures[name] = intel.failure(name, exc)
        self.assertEqual(data['diagnostics'], intel.diagnostics(markets, END, failures, v3))
        self.assertEqual(len(data['diagnostics']), len(shadow.NAMES))
        self.assertEqual(len(data['diagnostics']), 29)

    def test_quote_only_matches_v3_without_diagnostics(self):
        src = Source()
        api = ReadOnlyMt5(src)
        request = {'scan': False, 'quotes': ['EURJPYc']}
        v3 = shadow.observe(api, request, lambda: END)
        data = intel.observe(api, request, lambda: END)
        self.assertEqual(data, v3)
        self.assertNotIn('diagnostics', data)

    def test_all_diagnostics_report_stale_ticks(self):
        src = Source()
        src.stale = True
        api = ReadOnlyMt5(src)
        data = intel.observe(api, {'scan': True, 'quotes': []}, lambda: END)
        self.assertEqual(data['rows'], [])
        self.assertEqual(data['valid'], 0)
        self.assertEqual(len(data['diagnostics']), 29)
        reasons = {d['symbol']: d['reason'] for d in data['diagnostics']}
        self.assertEqual(reasons['EURJPYc'], 'STALE_TICK')
        for d in data['diagnostics']:
            self.assertIn(d['reason'], {'STALE_TICK', 'CONTRACT_CHANGED'})
            self.assertFalse(d['valid'])
        self.assertGreaterEqual(sum(r == 'STALE_TICK' for r in reasons.values()), 26)

    def test_raw_errors_are_not_forwarded(self):
        raw = intel.failure('EURUSDc', ValueError('broker secret synthetic-1234'))
        self.assertEqual(raw, {'symbol': 'EURUSDc', 'reason': 'INVALID_DATA', 'valid': False})
        self.assertEqual(intel.failure('EURUSDc', ValueError('STALE_TICK'))['reason'], 'STALE_TICK')
        self.assertIn('STALE_TICK', intel.ERRORS)
        api = ReadOnlyMt5(Source())
        data = intel.observe(api, {'scan': True, 'quotes': ['EURJPYc']}, lambda: END)
        text = json.dumps(data, allow_nan=False)
        self.assertNotIn('secret', text)
        allowed = intel.ERRORS | {
            'QUALIFIED', 'NO_H4_TREND', 'LOW_NET_RR', 'H1_STRUCTURE',
            'FRAME_CONFLICT', 'M15_MOMENTUM', 'WAIT_SETUP', 'PRIMARY',
            'OUTSIDE_TOP_5', 'UNKNOWN_CORRELATION', 'CORRELATED',
            'WAIT_ALIGNMENT', 'WAIT_MOMENTUM', 'WATCHLIST',
            'LOW_SCORE', 'TOP_3_FULL', 'DUPLICATE', 'INVALID_MARKET'}
        for d in data['diagnostics']:
            self.assertIn(d['reason'], allowed)

    def test_shortlist_unchanged_when_diagnostics_fail(self):
        src = Source()
        api = ReadOnlyMt5(src)
        request = {'scan': True, 'quotes': []}
        expected = shadow.observe(api, request, lambda: END)
        with patch.object(intel, 'diagnostics', side_effect=RuntimeError('raw failure')):
            data = intel.observe(api, request, lambda: END)
        self.assertNotIn('diagnostics', data)
        self.assertEqual({k: v for k, v in data.items() if k != 'diagnostics'}, expected)
        self.assertGreater(len(expected['rows']), 0)

    def test_result_json_fits_budget_with_24_quotes(self):
        allowed = [n for n in shadow.NAMES if n not in shadow.FIVE]
        self.assertEqual(len(allowed), 24)
        api = ReadOnlyMt5(Source())
        data = intel.observe(api, {'scan': True, 'quotes': allowed}, lambda: END)
        self.assertEqual(len(data['quotes']), 24)
        encoded = json.dumps(data, allow_nan=False)
        self.assertLess(len(encoded), 32768)

    def test_unsafe_invocation_blocked_before_connection(self):
        with patch.object(shadow, '_connection') as connect, \
             patch.dict(intel.os.environ, {'MT5_TRADING_ENABLED': '1'}), \
             patch.object(intel.sys, 'argv', ['scanner_intelligence.py', '--shadow-readonly']):
            with self.assertRaises(shadow.InvalidData):
                intel.main()
            connect.assert_not_called()
