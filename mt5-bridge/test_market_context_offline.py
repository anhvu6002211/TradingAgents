"""5B/5C: replay the bridge and projection locally with FakeMt5. No terminal or AI calls."""
import json
import os
import unittest
from copy import deepcopy
from unittest import mock

import bridge_service
from fake_mt5 import NOW_UTC, FakeMt5
from market_analysis import build as build_context, compact_market_context
from test_service import ENV, build, seed_rates

ALLOWED_KEYS = {"schema_version", "status", "symbol", "source", "as_of_utc", "quality",
                "regime", "m15_profile", "sessions"}
CONSUMERS = 8


class CompactMarketContextOfflineTests(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ, ENV)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("MT5_SERVER_UTC_OFFSET_HOURS", None)
        self.fake = FakeMt5(NOW_UTC)
        seed_rates(self.fake, "EURUSD")
        self.svc = build(self.fake)

    def _clean_snapshot(self):
        return self.svc.market_snapshot("EURUSD", {"M15": 48})

    # (1) clean snapshot -> build -> compact: size, allowlist, consumer isolation
    def test_compact_output_is_small_allowlisted_and_consumer_safe(self):
        snapshot = self._clean_snapshot()
        self.assertTrue(snapshot["analysis_allowed"], snapshot["hold_reasons"])
        context = build_context(snapshot, cutoff=NOW_UTC)
        base = compact_market_context(context, cutoff=NOW_UTC)

        self.assertEqual(base["status"], "OK")
        self.assertLessEqual(len(json.dumps(base, separators=(",", ":")).encode("utf-8")), 2048)
        self.assertEqual(set(base), ALLOWED_KEYS)
        self.assertEqual(base["symbol"], "EURUSD")

        snapshot_copy = deepcopy(base)
        consumers = [deepcopy(base) for _ in range(CONSUMERS)]
        for c in consumers:
            self.assertEqual(c, base)
            self.assertEqual(c["symbol"], base["symbol"])
            self.assertEqual(c["as_of_utc"], base["as_of_utc"])
            self.assertEqual(c["regime"], base["regime"])

        # Mutate consumer 1 in several places; others and the base must stay untouched.
        consumers[0]["symbol"] = "XXXUSD"
        consumers[0]["regime"]["alignment"] = "TAMPERED"
        consumers[0]["m15_profile"]["status"] = "TAMPERED"
        consumers[0]["extra"] = "injected"
        for c in consumers[1:]:
            self.assertEqual(c, snapshot_copy)
        self.assertEqual(base, snapshot_copy)
        self.assertEqual(base["symbol"], "EURUSD")
        self.assertNotIn("extra", base)

    # (2) upstream hold: engine not called, compact yields fixed HOLD
    def test_upstream_hold_yields_unavailable_hold_without_engine(self):
        self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, 12, age_s=120)
        with mock.patch.object(bridge_service, "build_market_context") as engine:
            ctx = self.svc.market_context("EURUSD")
        engine.assert_not_called()
        self.assertFalse(ctx["analysis_allowed"])

        self.assertEqual(compact_market_context(ctx, cutoff=NOW_UTC),
                         {"schema_version": 1, "status": "UNAVAILABLE", "reason": "HOLD"})

    def test_one_bridge_read_and_build_for_eight_json_readers(self):
        with (mock.patch.object(self.svc, 'market_snapshot', wraps=self.svc.market_snapshot) as fetch,
              mock.patch.object(bridge_service, 'build_market_context', wraps=build_context) as engine):
            bundle = self.svc.market_context('EURUSD')
            projected = compact_market_context(bundle['market_context'], cutoff=NOW_UTC)
            payload = json.dumps(projected, allow_nan=False, separators=(',', ':')).encode('utf-8')
            readers = [json.loads(payload) for _ in range(CONSUMERS)]
            fetch.assert_called_once_with('EURUSD', None)
            engine.assert_called_once()
        self.assertEqual(projected['status'], 'OK')
        self.assertEqual(projected['as_of_utc'], bundle['as_of_utc'])
        self.assertEqual(set(projected), ALLOWED_KEYS)
        self.assertLessEqual(len(payload), 2048)
        self.assertTrue(all(result == projected for result in readers))
        readers[0]['quality']['gaps']['M15'] = 999
        self.assertTrue(all(result == projected for result in readers[1:]))

    def test_two_symbols_expire_independently_at_tick_boundary(self):
        seed_rates(self.fake, 'GBPUSD')
        self.fake.ticks['EURUSD'] = self.fake.make_tick(1.1, 12, age_s=1)
        self.fake.ticks['GBPUSD'] = self.fake.make_tick(1.27, 12, age_s=5)
        eur, gbp = (self.svc.market_context(s)['market_context'] for s in ('EURUSD', 'GBPUSD'))
        for item, symbol, age in ((eur, 'EURUSD', 1), (gbp, 'GBPUSD', 5)):
            with self.subTest(symbol=symbol):
                deadline = NOW_UTC + 30 - age
                current = compact_market_context(item, cutoff=deadline)
                self.assertEqual(current['status'], 'OK')
                self.assertEqual(current['symbol'], symbol)
                self.assertEqual(compact_market_context(item, cutoff=deadline + 1),
                                 {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': 'STALE'})
        self.assertEqual(compact_market_context(eur, cutoff=NOW_UTC + 26)['status'], 'OK')
        self.assertEqual(compact_market_context(gbp, cutoff=NOW_UTC + 26)['reason'], 'STALE')

    def test_hold_after_clean_read_never_reuses_previous_prices(self):
        clean = self.svc.market_context('EURUSD')
        self.assertEqual(compact_market_context(clean['market_context'], cutoff=NOW_UTC)['status'], 'OK')
        self.fake.ticks['EURUSD'] = self.fake.make_tick(1.1, 80, age_s=1)
        held = self.svc.market_context('EURUSD')
        self.assertFalse(held['analysis_allowed'])
        self.assertEqual(held['market_context'], {'status': 'UNAVAILABLE', 'reason': 'UPSTREAM_HOLD'})
        self.assertEqual(compact_market_context(held, cutoff=NOW_UTC),
                         {'schema_version': 1, 'status': 'UNAVAILABLE', 'reason': 'HOLD'})

    # (3a) stale evidence -> fixed STALE
    def test_stale_context_yields_fixed_unavailable(self):
        context = build_context(self._clean_snapshot(), cutoff=NOW_UTC)
        out = compact_market_context(context, cutoff=NOW_UTC + 3600)
        self.assertEqual(out, {"schema_version": 1, "status": "UNAVAILABLE", "reason": "STALE"})

    # (3b) malformed evidence -> fixed MALFORMED, no engine text echoed
    def test_malformed_context_yields_fixed_unavailable(self):
        context = build_context(self._clean_snapshot(), cutoff=NOW_UTC)

        wrong_schema = deepcopy(context)
        wrong_schema["schema_version"] = 99
        missing_quote = deepcopy(context)
        del missing_quote["quote"]

        for bad in (wrong_schema, missing_quote):
            out = compact_market_context(bad, cutoff=NOW_UTC)
            self.assertEqual(out, {"schema_version": 1, "status": "UNAVAILABLE", "reason": "MALFORMED"})
            self.assertNotIn("99", json.dumps(out))

    def test_invalid_cutoff_is_rejected(self):
        context = build_context(self._clean_snapshot(), cutoff=NOW_UTC)
        with self.assertRaises(ValueError):
            compact_market_context(context, cutoff=float("nan"))


if __name__ == "__main__":
    unittest.main()
