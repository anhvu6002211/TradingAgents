"""Synthetic tests for scanner_recovery.observe. No terminal, execution or network."""
from types import SimpleNamespace
import unittest

from market_analysis.quality import timestamp
from readonly_guard import ReadOnlyMt5
from scanner_demo import END, demo
import scanner_recovery as recovery


class Source:
    TIMEFRAME_H1 = 'H1'
    TIMEFRAME_H4 = 'H4'
    TIMEFRAME_M15 = 'M15'

    def __init__(self):
        self.snaps = {m['snapshot']['symbol']: m['snapshot'] for m in demo()['markets']}
        self.stale = False
        self.transient_m15 = 0
        self.persistent_m15 = False
        self.seen = []
        self.rates = []

    def symbol_info(self, name):
        self.seen.append(name)
        return SimpleNamespace(**self.snaps[name]['specs'], trade_mode=4)

    def symbol_info_tick(self, name):
        q = self.snaps[name]['tick']
        return SimpleNamespace(bid=q['bid'], ask=q['ask'], time=END - (31 if self.stale else 0))

    def copy_rates_from_pos(self, name, tf, pos, count):
        self.rates.append((name, tf))
        rows = self.snaps[name]['timeframes'][tf]['rows']
        closed = [dict(time=int(timestamp(t)), open=o, high=h, low=l, close=c, spread=1,
                       tick_volume=v) for t, o, h, l, c, v in rows]
        shift = 0
        if name == 'AUDJPYc' and tf == 'M15':
            if self.persistent_m15:
                shift = 900
            elif self.transient_m15 > 0:
                self.transient_m15 -= 1
                shift = 900
        if shift:
            closed = [dict(r, time=r['time'] - shift) for r in closed]
        return closed + [dict(closed[-1], time=END, high=9999)]


def _item(data, name):
    for item in data.get('diagnostics') or []:
        if item.get('symbol') == name:
            return item
    return None


class RecoveryTests(unittest.TestCase):
    REQUEST = {'scan': True, 'quotes': []}

    def _observe(self, src, request=None):
        waits = []
        data = recovery.observe(ReadOnlyMt5(src), request or dict(self.REQUEST),
                                now=lambda: END, wait=lambda seconds: waits.append(seconds))
        return data, waits

    def test_zero_commission_keeps_spread_and_eth_guard(self):
        data, _ = self._observe(Source(), dict(self.REQUEST, focused=True, zeroCommission=True))
        self.assertTrue(data['rows'])
        self.assertTrue(all(r['fee'] == 0 for r in data['rows']))
        primary = {'EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc'}
        self.assertEqual(recovery.FOCUSED_PRIMARY, primary)
        self.assertEqual(len(set(recovery.v3.NAMES) - primary), 25)
        self.assertTrue(all(r['symbol'] not in primary for r in data['rows']))
        self.assertGreater(_item(data, 'AUDJPYc')['spread'], 0)
        self.assertFalse(_item(data, 'ETHUSDc')['valid'])

    def test_transient_shift_retries_once_and_stays_valid(self):
        baseline, _ = self._observe(Source())
        expected = _item(baseline, 'AUDJPYc')
        self.assertIsNotNone(expected)
        self.assertTrue(expected['valid'])

        src = Source()
        src.transient_m15 = 1
        data, waits = self._observe(src)
        self.assertEqual(len(waits), 1)
        self.assertEqual(src.rates.count(('AUDJPYc', 'M15')), 2)
        item = _item(data, 'AUDJPYc')
        self.assertIsNotNone(item)
        self.assertIs(item.get('retry'), True)
        self.assertEqual(item['valid'], expected['valid'])

    def test_persistent_shift_reports_stale_bars(self):
        src = Source()
        src.persistent_m15 = True
        data, waits = self._observe(src)
        self.assertEqual(len(waits), 1)
        self.assertEqual(src.rates.count(('AUDJPYc', 'M15')), 2)
        item = _item(data, 'AUDJPYc')
        self.assertIsNotNone(item)
        self.assertIs(item.get('retry'), True)
        self.assertIs(item['valid'], False)
        self.assertEqual(item['reason'], 'STALE_BARS')
        self.assertGreaterEqual(item['ages']['M15'], 900)

    def test_fresh_source_never_retries(self):
        src = Source()
        data, waits = self._observe(src)
        self.assertEqual(waits, [])
        counts = {}
        for name, _ in src.rates:
            counts[name] = counts.get(name, 0) + 1
        self.assertTrue(counts)
        self.assertTrue(all(count == 3 for count in counts.values()))
        item = _item(data, 'AUDJPYc')
        self.assertIsNotNone(item)
        self.assertIsNot(item.get('retry'), True)

    def test_quote_only_reads_no_snapshots(self):
        src = Source()
        data, waits = self._observe(src, {'scan': False, 'quotes': ['EURJPYc']})
        self.assertEqual(waits, [])
        self.assertEqual(src.seen, [])
        self.assertEqual(src.rates, [])
        self.assertIn('EURJPYc', data['quotes'])

    def test_stale_tick_never_retries(self):
        src = Source()
        src.stale = True
        data, waits = self._observe(src, {'scan': True, 'quotes': ['EURJPYc']})
        self.assertEqual(waits, [])
        self.assertEqual(data['quotes'], {})
        self.assertEqual(data['rows'], [])
        per_symbol = {}
        for name, _ in src.rates:
            per_symbol[name] = per_symbol.get(name, 0) + 1
        self.assertTrue(per_symbol)
        self.assertTrue(all(count == 3 for count in per_symbol.values()))


if __name__ == '__main__':
    unittest.main()
