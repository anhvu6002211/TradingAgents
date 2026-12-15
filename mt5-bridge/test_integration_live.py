"""Live read-only integration tests against the MT5 terminal the user signed in to by hand.

Skipped unless MT5_INTEGRATION=1. They only read data and run hypothetical calculations;
no order is ever created. Run:
    $env:MT5_INTEGRATION = "1"; .\\.venv\\Scripts\\python.exe -m unittest -v test_integration_live
"""
import os
import unittest

LIVE = os.environ.get("MT5_INTEGRATION") == "1"


@unittest.skipUnless(LIVE, "set MT5_INTEGRATION=1 with MetaTrader 5 open and signed in")
class LiveMt5Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from bridge_service import Mt5Service
        from mt5_connection import Mt5Connection
        from symbols import allowed_symbols

        cls.conn = Mt5Connection()
        cls.svc = Mt5Service(cls.conn)
        cls.symbols = list(allowed_symbols())
        cls.health = cls.svc.health()

    @classmethod
    def tearDownClass(cls):
        cls.conn.shutdown()

    def require_connected(self):
        if not self.health.get("connected"):
            self.fail(f"MT5 not connected: {self.health.get('error')}")

    def test_a_connection(self):
        self.require_connected()
        self.assertTrue(self.health["terminal"]["connected_to_trade_server"])
        print("\n  broker:", self.health["account"]["broker"], "| server:", self.health["account"]["server"],
              "| currency:", self.health["account"]["currency"], "| type:", self.health["account"]["account_type"])

    def test_b_account_snapshot(self):
        self.require_connected()
        a = self.svc.account_snapshot()
        self.assertGreaterEqual(a["balance"], 0)
        self.assertTrue(a["currency"])

    def _specs(self, symbol):
        self.require_connected()
        if symbol not in self.symbols:
            self.skipTest(f"{symbol} not in MT5_ALLOWED_SYMBOLS ({self.symbols})")
        s = self.svc.symbol_specs(symbol)
        print(f"\n  {symbol}: digits={s['digits']} point={s['point']} tick_value={s['trade_tick_value']} "
              f"contract={s['trade_contract_size']} vol={s['volume_min']}/{s['volume_max']}/{s['volume_step']} "
              f"stops={s['trade_stops_level']} mode={s['trade_mode_name']}")
        self.assertTrue(s["eligible_for_trade_analysis"], s["eligibility_problems"])

    def test_c_eurusd_specs(self):
        self._specs(os.environ.get("MT5_TEST_EURUSD", "EURUSD"))

    def test_d_gbpusd_specs(self):
        self._specs(os.environ.get("MT5_TEST_GBPUSD", "GBPUSD"))

    def _candles(self, tf):
        self.require_connected()
        for symbol in self.symbols:
            with self.subTest(symbol=symbol):
                d = self.svc.closed_candles(symbol, tf, 100)
                q = d["quality"]
                print(f"\n  {symbol} {tf}: {q['closed_count']} closed, last close {q['last_closed_close_utc']}, "
                      f"stale={q['stale']}, errors={q['errors']}, warnings={q['warnings']}")
                self.assertGreater(d["count"], 0)
                self.assertTrue(q["valid"], q["errors"])

    def test_e_h4(self):
        self._candles("H4")

    def test_f_h1(self):
        self._candles("H1")

    def test_g_m15(self):
        self._candles("M15")

    def test_h_tick_and_spread(self):
        self.require_connected()
        for symbol in self.symbols:
            with self.subTest(symbol=symbol):
                t = self.svc.tick(symbol)
                print(f"\n  {symbol}: bid={t['bid']} ask={t['ask']} spread={t.get('spread_points')}pts "
                      f"fresh={t['fresh']} {t.get('problems')}")
                self.assertGreater(t["ask"], 0)
                self.assertGreaterEqual(t["ask"], t["bid"])

    def test_i_open_positions(self):
        self.require_connected()
        p = self.svc.open_positions()
        print(f"\n  positions={p['count']} known_risk={p['total_known_risk']} unknown={p['unknown_risk_count']}")
        self.assertEqual(p["count"], len(p["positions"]))

    def test_j_risk_engine_on_live_specs(self):
        self.require_connected()
        symbol = self.symbols[0]
        t = self.svc.tick(symbol)
        point = self.svc.symbol_specs(symbol)["point"]
        r = self.svc.position_size(symbol, "buy", t["ask"], round(t["ask"] - 300 * point, 6))
        print(f"\n  {symbol} hypothetical BUY, 300-point stop -> {r['decision']} volume={r['volume']} "
              f"reasons={r['reasons']}")
        self.assertIn(r["decision"], {"RISK_APPROVED", "HOLD"})
        if r["decision"] == "RISK_APPROVED":
            self.assertLessEqual(r["sizing"]["estimated_risk"], r["sizing"]["allowed_risk"] + 1e-6)

    def test_k_reconnect(self):
        self.require_connected()
        self.conn.shutdown()
        self.assertTrue(self.svc.health()["connected"])

    def test_l_no_orders_created(self):
        self.require_connected()
        before = self.conn.ensure().positions_total()
        self.svc.market_snapshot(self.symbols[0])
        self.assertEqual(self.conn.ensure().positions_total(), before)


if __name__ == "__main__":
    unittest.main()
