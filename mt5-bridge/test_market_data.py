"""E/F/G (H4/H1/M15 candles) and H (tick/spread) - pure unit tests with simulated data."""
import unittest
from datetime import datetime, timezone

from fake_mt5 import NOW_UTC, SERVER_OFFSET, FakeMt5, last_open, make_rates
from market_data import TIMEFRAME_SECONDS, build_candles, build_tick


def candles(tf, rows, now=NOW_UTC, offset=SERVER_OFFSET):
    return build_candles(rows, timeframe=tf, offset_seconds=offset, now_utc=now)


class CandleTests(unittest.TestCase):
    def test_each_timeframe_returns_closed_utc_candles(self):
        for tf, seconds in TIMEFRAME_SECONDS.items():
            with self.subTest(tf=tf):
                rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, seconds), timeframe_s=seconds, count=30)
                out, q = candles(tf, rows)
                self.assertTrue(q["valid"], q)
                self.assertFalse(q["stale"], q)
                self.assertEqual(len(out), 30)
                self.assertEqual(q["dropped_forming"], 1)  # the forming bar is never returned
                expected = datetime.fromtimestamp(last_open(NOW_UTC, seconds), tz=timezone.utc)
                self.assertEqual(out[-1]["time_utc"], expected.isoformat().replace("+00:00", "Z"))
                for c in out:
                    self.assertTrue(c["closed"])
                    for key in ("time_utc", "open", "high", "low", "close", "tick_volume", "spread_points"):
                        self.assertIn(key, c)

    def test_server_time_is_converted_to_utc(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 3600), timeframe_s=3600, count=12)
        out, _ = candles("H1", rows)
        self.assertEqual(out[-1]["time_utc"], "2026-12-09T09:00:00Z")

    def test_duplicates_are_errors(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 3600), timeframe_s=3600, count=12)
        rows.insert(5, dict(rows[5]))
        _, q = candles("H1", rows)
        self.assertFalse(q["valid"])
        self.assertEqual(q["duplicates"], 1)

    def test_out_of_order_and_bad_ohlc_are_errors(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 3600), timeframe_s=3600, count=12)
        rows[3], rows[4] = rows[4], rows[3]
        rows[6] = rows[6] | {"high": rows[6]["low"] - 0.001}
        _, q = candles("H1", rows)
        self.assertFalse(q["valid"])
        self.assertTrue(any("out-of-order" in e for e in q["errors"]))
        self.assertTrue(any("invalid OHLC" in e for e in q["errors"]))

    def test_invalid_timestamp_and_misalignment(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 900), timeframe_s=900, count=12)
        rows[2] = rows[2] | {"time": rows[2]["time"] + 7}
        rows[0] = rows[0] | {"time": 0}
        _, q = candles("M15", rows)
        self.assertFalse(q["valid"])
        self.assertTrue(any("not aligned" in e for e in q["errors"]))
        self.assertTrue(any("invalid timestamp" in e for e in q["errors"]))

    def test_missing_intraweek_bars_are_reported(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 900), timeframe_s=900, count=40)
        del rows[20:25]
        _, q = candles("M15", rows)
        self.assertEqual(q["missing_bars_intraweek"], 5)
        self.assertFalse(q["valid"])  # 5/40 > 2% threshold

    def test_weekend_gap_is_not_missing_data(self):
        friday_close = int(datetime(2026, 12, 4, 21, 0, tzinfo=timezone.utc).timestamp())
        monday = int(datetime(2026, 12, 6, 22, 0, tzinfo=timezone.utc).timestamp())  # Sunday 22:00 UTC open
        before = make_rates(last_closed_open_utc=friday_close - 3600, timeframe_s=3600, count=10, include_forming=False)
        after = make_rates(last_closed_open_utc=monday + 5 * 3600, timeframe_s=3600, count=6, include_forming=False)
        _, q = candles("H1", before + after, now=monday + 6 * 3600 + 30)
        self.assertEqual(q["missing_bars_intraweek"], 0)
        self.assertEqual(q["weekend_gaps"], 1)
        self.assertTrue(q["valid"], q)

    def test_weekend_gap_is_missing_when_not_allowed(self):
        friday_close = int(datetime(2026, 12, 4, 21, 0, tzinfo=timezone.utc).timestamp())
        monday = int(datetime(2026, 12, 6, 22, 0, tzinfo=timezone.utc).timestamp())  # Sunday 22:00 UTC open
        before = make_rates(last_closed_open_utc=friday_close - 3600, timeframe_s=3600, count=10, include_forming=False)
        after = make_rates(last_closed_open_utc=monday + 5 * 3600, timeframe_s=3600, count=6, include_forming=False)
        _, q = build_candles(before + after, timeframe="H1", offset_seconds=SERVER_OFFSET,
                             now_utc=monday + 6 * 3600 + 30, allow_weekend_gap=False,
                             max_session_break_seconds=7200)
        self.assertEqual(q["weekend_gaps"], 0)
        self.assertGreater(q["missing_bars_intraweek"], 0)
        self.assertFalse(q["valid"])

    def test_bad_tick_volume_or_fractional_timestamp_is_invalid(self):
        base = make_rates(last_closed_open_utc=last_open(NOW_UTC, 3600), timeframe_s=3600, count=12,
                          include_forming=False)
        cases = [("tick_volume", -1), ("tick_volume", 0.5), ("tick_volume", float("inf")),
                 ("time", base[5]["time"] + 0.5)]
        for key, value in cases:
            with self.subTest(key=key, value=value):
                rows = [dict(r) for r in base]
                rows[5][key] = value
                _, q = candles("H1", rows)
                self.assertFalse(q["valid"], q)

    def test_short_daily_break_allowed_only_when_configured(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 900), timeframe_s=900, count=40)
        del rows[20:24]  # one hour missing, like gold's daily close
        _, fx = candles("M15", rows)
        self.assertEqual(fx["missing_bars_intraweek"], 4)
        self.assertFalse(fx["valid"])
        _, gold = build_candles(rows, timeframe="M15", offset_seconds=SERVER_OFFSET, now_utc=NOW_UTC,
                                max_session_break_seconds=7200)
        self.assertEqual(gold["session_breaks"], 1)
        self.assertEqual(gold["missing_bars_intraweek"], 0)
        self.assertTrue(gold["valid"], gold)

    def test_gap_longer_than_session_break_is_still_missing_data(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 900), timeframe_s=900, count=60)
        del rows[20:32]  # three hours missing
        _, q = build_candles(rows, timeframe="M15", offset_seconds=SERVER_OFFSET, now_utc=NOW_UTC,
                             max_session_break_seconds=7200)
        self.assertEqual(q["session_breaks"], 0)
        self.assertEqual(q["missing_bars_intraweek"], 12)

    def test_stale_series_is_flagged(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 3600) - 5 * 3600, timeframe_s=3600, count=12,
                          include_forming=False)
        _, q = candles("H1", rows)
        self.assertTrue(q["stale"])

    def test_stale_threshold_boundary(self):
        rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, 3600), timeframe_s=3600, count=12,
                          include_forming=False)
        last_close = last_open(NOW_UTC, 3600) + 3600
        _, fresh = candles("H1", rows, now=last_close + 3780)
        self.assertTrue(fresh["valid"], fresh)
        self.assertFalse(fresh["stale"], fresh)
        _, stale = candles("H1", rows, now=last_close + 3781)
        self.assertTrue(stale["valid"], stale)
        self.assertTrue(stale["stale"], stale)

    def test_empty_history_is_invalid(self):
        out, q = candles("H4", [])
        self.assertEqual(out, [])
        self.assertFalse(q["valid"])
        self.assertTrue(q["stale"])


class TickTests(unittest.TestCase):
    def setUp(self):
        self.mt5 = FakeMt5(NOW_UTC)

    def test_fresh_tick_and_spread_points(self):
        t = build_tick(self.mt5.make_tick(1.1, 12, 2), point=0.00001, offset_seconds=SERVER_OFFSET,
                       now_utc=NOW_UTC, max_age_s=30)
        self.assertTrue(t["fresh"])
        self.assertEqual(t["spread_points"], 12)
        self.assertAlmostEqual(t["spread_price"], 0.00012)
        self.assertEqual(t["age_seconds"], 2)

    def test_stale_tick(self):
        t = build_tick(self.mt5.make_tick(1.1, 12, 600), point=0.00001, offset_seconds=SERVER_OFFSET,
                       now_utc=NOW_UTC, max_age_s=30)
        self.assertFalse(t["fresh"])
        self.assertIn("old", t["problems"][0])

    def test_tick_precision_and_hard_age_limit(self):
        for delta_ms, expected in [(1, False), (1000, False), (0, True), (-30000, True), (-30001, False)]:
            tick = self.mt5.make_tick(1.1, 12, 0)
            tick.time_msc = int(tick.time * 1000) + delta_ms
            tick.time = tick.time_msc // 1000
            result = build_tick(tick, point=.00001, offset_seconds=SERVER_OFFSET,
                                now_utc=NOW_UTC, max_age_s=60)
            self.assertEqual(result["fresh"], expected, delta_ms)

    def test_wrong_offset_is_detected_as_future_tick(self):
        t = build_tick(self.mt5.make_tick(1.1, 12, 1), point=0.00001, offset_seconds=0,
                       now_utc=NOW_UTC, max_age_s=30)
        self.assertFalse(t["fresh"])
        self.assertTrue(any("future" in p for p in t["problems"]))

    def test_crossed_quote_is_invalid(self):
        tick = self.mt5.make_tick(1.1, 12, 1)
        tick.ask = 1.0999
        t = build_tick(tick, point=0.00001, offset_seconds=SERVER_OFFSET, now_utc=NOW_UTC, max_age_s=30)
        self.assertFalse(t["fresh"])


if __name__ == "__main__":
    unittest.main()
