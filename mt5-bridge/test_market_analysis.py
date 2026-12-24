"""Deterministic offline tests. Only synthetic closed bars, never a terminal or feed."""
import json
import math
import random
import sys
import unittest
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from market_analysis import ContextBuilder, InvalidData, build, compact_market_context
from market_analysis.profiles import histogram, profile, summarize, window
from market_analysis.quality import Bar, PERIODS, utc
from market_analysis.regime import alignment, describe

NOW = int(datetime(2026, 12, 9, 12, tzinfo=timezone.utc).timestamp())


def bars(count=64, *, period=900, drift=0, end=NOW):
    result = []
    for i in range(count):
        price = 100 + i * drift
        result.append(Bar(end - (count - i) * period, price, price + 1, price - 1,
                          price + 0.5, 10 + i % 5))
    return tuple(result)


def frame(period, count, end):
    series = bars(count, period=period, end=end - end % period)
    return {
        'quality': {'valid': True, 'stale': False, 'errors': [], 'closed_count': count,
                    'last_closed_open_utc': utc(series[-1].time),
                    'last_closed_close_utc': utc(series[-1].time + period)},
        'columns': ['time_utc', 'open', 'high', 'low', 'close', 'tick_volume', 'spread_points'],
        'rows': [[utc(b.time), b.open, b.high, b.low, b.close, b.ticks, 2] for b in series],
    }


def snapshot(m15=64, end=NOW):
    counts = {'H4': 60, 'H1': 72, 'M15': m15}
    return {
        'symbol': 'SIMc', 'source': 'Synthetic offline bars', 'as_of_utc': utc(end),
        'analysis_allowed': True, 'hold_reasons': [],
        'specs': {'eligible_for_trade_analysis': True, 'point': 0.01, 'trade_tick_size': 0.01},
        'tick': {'bid': 100.5, 'ask': 100.52, 'spread_points': 2,
                 'time_utc': utc(end - 2), 'fresh': True, 'problems': []},
        'limits_points': {'max_spread': 10},
        'timeframes': {tf: frame(period, counts[tf], end) for tf, period in PERIODS.items()},
    }


class QualityTests(unittest.TestCase):
    def test_bad_rows_do_not_pass_upstream_valid_flag(self):
        for column, value, reason in [(0, utc(NOW), 'UNALIGNED_OR_FORMING'),
                                      (0, utc(NOW - 901), 'UNALIGNED_OR_FORMING'),
                                      (0, utc(NOW - 1800), 'UNORDERED_OR_OVERLAPPING'),
                                      (0, utc(NOW - 2700), 'UNORDERED_OR_OVERLAPPING'),
                                      (2, math.nan, 'INVALID_NUMBER'), (3, 102, 'INVALID_OHLC'),
                                      (5, -1, 'INVALID_TICK_VOLUME'), (5, True, 'INVALID_TICK_VOLUME')]:
            with self.subTest(column=column, value=value):
                data = snapshot()
                data['timeframes']['M15']['rows'][-1][column] = value
                with self.assertRaisesRegex(InvalidData, reason):
                    build(data, cutoff=NOW)

    def test_closed_at_cutoff_but_not_at_snapshot_is_rejected(self):
        data = snapshot()
        data['as_of_utc'] = utc(NOW - 1)
        with self.assertRaisesRegex(InvalidData, 'UNALIGNED_OR_FORMING'):
            build(data, cutoff=NOW)

    def test_upstream_validation_and_age(self):
        data = snapshot()
        for field in [{'analysis_allowed': False}, {'hold_reasons': ['gap']},
                      {'as_of_utc': utc(NOW + 1)}, {'source': ''}, {'timeframes': {}}]:
            with self.subTest(field=field), self.assertRaises(InvalidData):
                build({**data, **field}, cutoff=NOW)
        for bad in [{'bid': math.nan}, {'fresh': False}, {'time_utc': utc(NOW - 31)},
                    {'ask': 101, 'spread_points': 50}, {'ask': 100.4}, {'spread_points': 9}]:
            with self.subTest(bad=bad), self.assertRaises(InvalidData):
                build({**data, 'tick': {**data['tick'], **bad}}, cutoff=NOW)
        data['timeframes']['H1'] = frame(3600, 60, NOW - 7200)
        with self.assertRaisesRegex(InvalidData, 'STALE_BARS'):
            build(data, cutoff=NOW)

    def test_invalid_parameters(self):
        for opts in [{'value_area': 0}, {'value_area': 1.01}, {'value_area': math.nan},
                     {'profile_width': False}, {'profile_width': -1}, {'max_tick_age': 0},
                     {'sessions': {'invalid': (utc(NOW - 1), utc(NOW))}}]:
            with self.subTest(opts=opts), self.assertRaises(InvalidData):
                build(snapshot(), cutoff=NOW, **opts)


class ProfileTests(unittest.TestCase):
    def test_tpo_is_not_tick_volume(self):
        rows = (Bar(NOW - 1800, 10, 12, 10, 11, 12), Bar(NOW - 900, 12, 12, 12, 12, 1))
        first, weights, visits = histogram(rows, 1, 1)
        self.assertEqual((first, weights, visits), (10, [4, 4, 5], [1, 1, 2]))
        result = profile(rows, 1, 1, 0.68)
        self.assertEqual(result['tick_volume_profile']['total'], 13)
        self.assertEqual(result['tpo']['total'], 4)
        self.assertAlmostEqual(result['tick_weighted_vwap'], (11 * 12 + 12) / 13)

    def test_contiguous_area_and_nodes(self):
        result = summarize([1, 8, 2, 6, 1], 100, Decimal('0.01'), 0.68)
        self.assertEqual((result['val'], result['poc'], result['vah']), (1.01, 1.01, 1.03))
        self.assertEqual(result['hvn'], [1.01, 1.03])
        self.assertEqual(result['lvn'], [1.02])
        self.assertEqual(summarize([1, 5, 5, 1], 1, Decimal(1), 0.7)['hvn'], [2])

    def test_conservation_across_price_grids(self):
        rng = random.Random(37)
        for width in (1, 3, 25, 100):
            rows = tuple(replace(b, ticks=rng.randrange(1, 1000), high=101 + rng.randrange(10) / 100)
                         for b in bars(96))
            _, weights, _ = histogram(rows, 0.01, width)
            self.assertAlmostEqual(math.fsum(weights), sum(b.ticks for b in rows))
            for key in ('tpo', 'tick_volume_profile'):
                out = profile(rows, 0.01, width, 0.68)[key]
                self.assertLessEqual(out['val'], out['poc'])
                self.assertLessEqual(out['poc'], out['vah'])
                self.assertGreaterEqual(out['area_share'], 0.68)

    def test_zero_volume_and_invalid_grid(self):
        rows = tuple(replace(b, ticks=0) for b in bars())
        result = profile(rows, 0.01, 1, 0.68)
        self.assertEqual(result['tick_volume_profile']['reason'], 'ZERO_TICK_VOLUME')
        self.assertIsNone(result['tick_weighted_vwap'])
        self.assertEqual(result['tpo']['status'], 'OK')
        self.assertEqual(profile(rows, 0.00001, 1, 0.68)['reason'], 'TOO_MANY_LEVELS')
        self.assertEqual(profile(rows, 0.03, 1, 0.68)['reason'], 'PRICE_OFF_TICK_GRID')

    def test_missing_session_and_gap(self):
        rows = bars()
        incomplete = window(rows[:3] + rows[4:], rows[0].time, NOW, 0.01, 1, 0.68)
        self.assertEqual(incomplete['reason'], 'INCOMPLETE_WINDOW')
        result = build(snapshot(), cutoff=NOW)
        self.assertEqual(result['sessions']['previous_utc_day']['reason'], 'INCOMPLETE_WINDOW')
        self.assertEqual(result['sessions']['current_utc_day']['bars'], 48)
        self.assertEqual(result['m15_profile']['bars'], 64)

    def test_completed_and_developing_sessions(self):
        sessions = {'closed': (utc(NOW - 7200), utc(NOW - 3600)),
                    'forming': (utc(NOW - 3600), utc(NOW + 7200))}
        data = snapshot(160, end=NOW + 300)  # Five minutes into an unclosed M15 candle.
        rows = data['timeframes']['M15']['rows']
        rows[-4][5] = 1000  # First bar of the next session, not the last closed-session bar.
        out = build(data, cutoff=NOW + 300, sessions=sessions)['sessions']
        self.assertEqual(out['previous_utc_day']['bars'], 96)
        self.assertEqual(out['closed']['bars'], 4)
        self.assertEqual(out['closed']['tick_volume_profile']['total'], sum(r[5] for r in rows[-8:-4]))
        self.assertEqual(out['forming']['tick_volume_profile']['total'], sum(r[5] for r in rows[-4:]))
        self.assertNotIn('developing_poc', out['closed'])
        self.assertEqual(out['forming']['end_utc'], utc(NOW))
        self.assertIsNotNone(out['forming']['developing_poc']['previous'])

    def test_prior_day_does_not_change_with_today(self):
        data = snapshot(160)
        original = build(data, cutoff=NOW)
        data['timeframes']['M15']['rows'][-1][2] = 1000
        after = build(data, cutoff=NOW)
        self.assertEqual(original['sessions']['previous_utc_day'], after['sessions']['previous_utc_day'])
        self.assertEqual(after['sessions']['previous_utc_day']['ticks_per_bucket'], 1)
        self.assertGreater(after['sessions']['current_utc_day']['ticks_per_bucket'], 1)
        self.assertLessEqual(after['m15_profile']['levels'], 4096)
        fixed = build(data, cutoff=NOW, profile_width=1)
        self.assertEqual(fixed['m15_profile']['reason'], 'TOO_MANY_LEVELS')
        self.assertEqual(fixed['sessions']['previous_utc_day'], after['sessions']['previous_utc_day'])
        self.assertEqual(original['m15_profile']['developing_poc']['previous'],
                         after['m15_profile']['developing_poc']['previous'])


class ContextTests(unittest.TestCase):
    def test_regime_and_alignment(self):
        up = describe(bars(drift=0.2), 'M15')
        down = describe(bars(drift=-0.2), 'M15')
        self.assertEqual(up['regime'], 'TRENDING_UP')
        self.assertEqual(down['regime'], 'TRENDING_DOWN')
        self.assertEqual(describe(bars(), 'M15')['regime'], 'RANGING')
        self.assertEqual(describe(bars(31), 'M15')['regime'], 'UNCLEAR')
        shock = bars()[:-1] + (replace(bars()[-1], high=112),)
        self.assertEqual(describe(shock, 'M15')['regime'], 'VOLATILE')
        self.assertEqual(alignment({'H4': up, 'H1': up, 'M15': down}), 'MIXED')
        self.assertEqual(alignment({'H4': up, 'H1': up, 'M15': up}), 'TRENDING_UP')

    def test_compact_isolated_context(self):
        data = snapshot()
        original = deepcopy(data)
        result = build(data, cutoff=NOW)
        self.assertEqual(data, original)
        self.assertEqual(result['source'], data['source'])
        self.assertEqual(result['quality']['volume_type'], 'broker_tick_volume')
        self.assertFalse(result['quality']['real_order_flow_available'])
        self.assertEqual(result['order_flow']['status'], 'UNAVAILABLE')
        for field in ('delta', 'cvd', 'absorption', 'footprint'):
            self.assertIsNone(result['order_flow'][field])
        self.assertFalse({'side', 'decision', 'lot_size', 'order', 'account'} & result.keys())
        self.assertLess(len(json.dumps(result, allow_nan=False)), len(json.dumps(data)))

    def test_cache_uses_history_not_fresh_quote_or_mutated_output(self):
        cache = ContextBuilder('test')
        data = snapshot()
        first = cache.build(data, cutoff=NOW)
        first['regime']['H4']['regime'] = 'edited'
        data['tick'].update(bid=100.6, ask=100.62)
        second = cache.build(data, cutoff=NOW)
        self.assertNotEqual(second['regime']['H4']['regime'], 'edited')
        self.assertEqual(second['quote']['bid'], 100.6)
        self.assertEqual(cache.cache_info()['regime']['hits'], 3)
        data['timeframes']['M15']['rows'][-1][5] += 1
        third = cache.build(data, cutoff=NOW)
        self.assertEqual(cache.cache_info()['regime']['misses'], 4)
        self.assertEqual(third['m15_profile']['tick_volume_profile']['total'],
                         second['m15_profile']['tick_volume_profile']['total'] + 1)
        with self.assertRaises(InvalidData):
            cache.build(data, cutoff=NOW + 31)
        cache.clear()
        self.assertEqual(cache.cache_info()['profile']['currsize'], 0)

    def test_cache_is_bounded_and_separated_by_symbol(self):
        cache = ContextBuilder('feed', capacity=4)
        for symbol in ['SIMc', 'OTHERc']:
            data = snapshot()
            data['symbol'] = symbol
            self.assertEqual(cache.build(data, cutoff=NOW)['symbol'], symbol)
        for info in cache.cache_info().values():
            self.assertEqual(info['hits'], 0)
            self.assertLessEqual(info['currsize'], 4)


class PrivacyTests(unittest.TestCase):
    def built(self):
        return build(snapshot(), cutoff=NOW)

    def test_allowlist_shape_and_no_private_fields(self):
        data = self.built()
        data.update(account={'login': 'PRIVATE', 'equity': 100}, positions=[{'ticket': 1, 'magic': 2}],
                    source='PRIVATE source', credentials='PRIVATE', timeframes={'rows': ['PRIVATE']})
        data['m15_profile']['tick_volume_profile']['extra'] = 'PRIVATE'
        data['quote'] = {'bid': 100.5, 'ask': 100.52, 'time_utc': data['quote']['time_utc']}
        data['m15_profile']['tpo'] = {'total': 4}
        data['m15_profile']['tick_weighted_vwap'] = 100.7
        data['sessions']['custom'] = {'status': 'OK'}
        gap = {'kind': 'SESSION_BREAK', 'missing': 1,
               'from_utc': utc(NOW - 3600), 'to_utc': utc(NOW - 1800)}
        data['quality']['gaps']['M15'] = 1
        data['quality']['gap_details']['M15'] = [dict(gap, ticket=1, credentials='PRIVATE')]
        out = compact_market_context(data, cutoff=NOW)
        self.assertEqual(set(out), {'schema_version', 'status', 'symbol', 'source', 'as_of_utc',
                                    'quality', 'regime', 'm15_profile', 'sessions'})
        self.assertEqual(out['status'], 'OK')
        self.assertEqual(set(out['quality']), {'closed_candles_only', 'volume_type',
                                               'real_order_flow_available', 'gaps', 'gap_details'})
        self.assertEqual(out['quality']['gap_details'], {'H4': [], 'H1': [], 'M15': [gap]})
        self.assertEqual(set(out['regime']), {'H4', 'H1', 'M15', 'alignment'})
        self.assertEqual(out['source'], 'market_analysis')
        self.assertEqual(set(out['quality']['gaps']), set(PERIODS))
        for tf in PERIODS:
            self.assertEqual(set(out['regime'][tf]), {'regime', 'as_of_utc'})
        self.assertEqual(set(out['m15_profile']), {'status', 'tick_volume_profile'})
        self.assertEqual(set(out['m15_profile']['tick_volume_profile']), {'status', 'poc', 'val', 'vah'})
        self.assertEqual(set(out['sessions']), {'previous_utc_day', 'current_utc_day'})
        self.assertEqual(set(out['sessions']['current_utc_day']), {'status', 'tick_volume_profile'})
        self.assertEqual(set(out['sessions']['current_utc_day']['tick_volume_profile']),
                         {'status', 'poc', 'val', 'vah'})
        self.assertNotIn('tpo', out['m15_profile'])
        self.assertNotIn('tick_weighted_vwap', out['m15_profile'])
        text = json.dumps(out)
        for leaked in ('PRIVATE', '"positions"', '"order_flow"', '"bid"', '"ticket"', '"profile_method"',
                       '"account"', '"magic"', '"quote"', '"rows"', '"total"', '"credentials"'):
            self.assertNotIn(leaked, text)

    def test_output_is_deep_copy_and_input_untouched(self):
        data = self.built()
        original = deepcopy(data)
        out = compact_market_context(data, cutoff=NOW)
        out['m15_profile']['tick_volume_profile']['poc'] = 0
        out['quality']['gaps']['M15'] = 100
        out['sessions']['current_utc_day']['tick_volume_profile'].clear()
        out['regime']['H4']['regime'] = 'edited'
        self.assertEqual(data, original)
        self.assertEqual(compact_market_context(data, cutoff=NOW)['regime']['H4']['regime'],
                         original['regime']['H4']['regime'])

    def test_hold_stale_and_malformed_return_fixed_unavailable(self):
        base = self.built()
        cases = [
            ({**base, 'status': 'HOLD'}, 'HOLD'),
            ({**base, 'analysis_allowed': False}, 'HOLD'),
            ({**base, 'as_of_utc': utc(NOW - 31)}, 'STALE'),
            ({**base, 'quote': {**base['quote'], 'time_utc': utc(NOW - 31)}}, 'STALE'),
            ({**base, 'quote': {**base['quote'], 'time_utc': utc(NOW + 1)}}, 'STALE'),
            ({**base, 'symbol': 'bad symbol!'}, 'MALFORMED'),
            ({**base, 'source': {'x': 1}}, 'MALFORMED'),
            ({**base, 'schema_version': 2}, 'MALFORMED'),
            ({**base, 'quality': {**base['quality'], 'volume_type': 'real_orders'}}, 'MALFORMED'),
            ({**base, 'm15_profile': {**base['m15_profile'], 'bars': {'n': 1}}}, 'MALFORMED'),
            ({**base, 'm15_profile': {**base['m15_profile'], 'status': ['OK']}}, 'MALFORMED'),
            ({**base, 'regime': {**base['regime'], 'alignment': 'LONG'}}, 'MALFORMED'),
            ({k: v for k, v in base.items() if k != 'sessions'}, 'MALFORMED'),
            (None, 'MALFORMED'),
        ]
        for context, reason in cases:
            with self.subTest(reason=reason):
                self.assertEqual(compact_market_context(context, cutoff=NOW),
                                 {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': reason})

    def test_nested_prices_and_wrong_session_window_are_rejected(self):
        base = build(snapshot(160), cutoff=NOW)
        self.assertEqual(compact_market_context(base, cutoff=NOW)['status'], 'OK')
        for path in [('m15_profile',), ('sessions', 'previous_utc_day'), ('sessions', 'current_utc_day')]:
            for field in ('poc', 'val', 'vah', 'end_utc'):
                with self.subTest(path=path, field=field):
                    data = deepcopy(base)
                    profile = data
                    for key in path:
                        profile = profile[key]
                    if field == 'end_utc':
                        profile[field] = utc(NOW + 900)
                    else:
                        profile['tick_volume_profile'][field] = {'private': 'PRIVATE'}
                    self.assertEqual(compact_market_context(data, cutoff=NOW),
                                     {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': 'MALFORMED'})

    def test_cutoff_is_required_and_validated(self):
        with self.assertRaises(TypeError):
            compact_market_context(self.built())
        for bad in ('x', True, math.nan, 0):
            with self.subTest(cutoff=bad), self.assertRaises(InvalidData):
                compact_market_context(self.built(), cutoff=bad)

    def test_serialized_size_cap(self):
        out = compact_market_context(self.built(), cutoff=NOW)
        self.assertNotEqual(out.get('status'), 'UNAVAILABLE')
        self.assertLessEqual(len(json.dumps(out).encode('utf-8')), 2048)
        import market_analysis.privacy as privacy
        original = privacy.MAX_BYTES
        try:
            privacy.MAX_BYTES = 100
            self.assertEqual(compact_market_context(self.built(), cutoff=NOW)['reason'], 'OVERSIZE')
        finally:
            privacy.MAX_BYTES = original


if __name__ == '__main__':
    unittest.main()
