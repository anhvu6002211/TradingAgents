import os
import unittest
from unittest import mock

from market_data import iso_utc
from risk_engine import RiskConfig, RiskConfigError, calculate_position_size, evaluate_trade_proposal


BASE = dict(
    balance=1000, per_trade_risk_pct=0.01, max_total_risk_pct=0.01,
    loss_per_lot=100, costs_per_lot=2, volume_min=0.01,
    volume_max=100, volume_step=0.01, existing_position_risks=[],
)


class RiskEngineTests(unittest.TestCase):
    def test_sizes_and_rounds_down(self):
        result = calculate_position_size(**BASE)
        self.assertTrue(result["approved"])
        self.assertEqual(result["volume"], 0.09)
        self.assertLessEqual(result["estimated_risk"], 10)

    def test_rejects_minimum_lot_over_budget(self):
        result = calculate_position_size(**(BASE | {"loss_per_lot": 2000}))
        self.assertFalse(result["approved"])
        self.assertIn("minimum volume", result["reason"])

    def test_aggregates_existing_risk(self):
        result = calculate_position_size(**(BASE | {"existing_position_risks": [20]}))
        self.assertFalse(result["approved"])
        self.assertIn("One-position", result["reason"])

    def test_fails_closed_for_unknown_existing_risk(self):
        result = calculate_position_size(**(BASE | {"existing_position_risks": [None]}))
        self.assertFalse(result["approved"])
        self.assertIn("unknown", result["reason"])

    def test_rejects_invalid_specs(self):
        with self.assertRaises(ValueError):
            calculate_position_size(**(BASE | {"volume_step": 0}))


SPECS = {"eligible_for_trade_analysis": True, "eligibility_problems": [], "point": 0.00001,
         "volume_min": 0.01, "volume_max": 100.0, "volume_step": 0.01, "trade_stops_level": 10}
NOW = 1767500000
TICK = {"time_utc": iso_utc(NOW - 1), "as_of_utc": iso_utc(NOW), "fresh": True, "age_seconds": 1.0, "bid": 1.10000, "ask": 1.10012, "spread_points": 12, "problems": []}
ACCOUNT = {"currency": "USD", "balance": 10_000.0, "equity": 10_000.0, "margin_free": 10_000.0}
CONFIG = RiskConfig(costs_per_lot=7.0, costs_currency="USD")


def profit_usd(side):
    # EURUSD-like: 1 point = 1 USD per lot.
    def calc(volume, exit_price):
        diff = (exit_price - 1.10012) if side == "buy" else (1.10000 - exit_price)
        return round(diff / 0.00001 * volume, 2)
    return calc


def evaluate(**overrides):
    side = overrides.pop("side", "buy")
    args = dict(side=side, entry_price=1.10012 if side == "buy" else 1.10000,
                stop_loss_price=1.09812 if side == "buy" else 1.10200, specs=SPECS, tick=TICK,
                account=ACCOUNT, existing_position_risks=[], config=CONFIG,
                clock=lambda: NOW, profit_for=profit_usd(side), margin_for=lambda v: 1100.0 * v)
    args.update(overrides)
    return evaluate_trade_proposal(**args)


class TradeProposalTests(unittest.TestCase):
    def test_approves_within_one_percent_and_rounds_down(self):
        for side in ("buy", "sell"):
            with self.subTest(side=side):
                r = evaluate(side=side)
                self.assertEqual(r["decision"], "RISK_APPROVED", r["reasons"])
                # 200 pt stop + 10 slippage + 12 spread = 222 pt -> 222 USD/lot + 7 costs = 229/lot
                self.assertAlmostEqual(r["loss_per_lot"], 222.0)
                self.assertEqual(r["volume"], 0.43)
                self.assertLessEqual(r["sizing"]["estimated_risk"], 100.0)

    def test_hold_when_costs_not_configured(self):
        r = evaluate(config=RiskConfig())
        self.assertEqual(r["decision"], "HOLD")
        self.assertTrue(any("MT5_ESTIMATED_COSTS_PER_LOT" in x for x in r["reasons"]))

    def test_hold_on_wide_spread_and_stale_tick(self):
        self.assertEqual(evaluate(tick=TICK | {"spread_points": 45})["decision"], "HOLD")
        stale = evaluate(tick=TICK | {"fresh": False, "age_seconds": 400, "problems": ["tick is 400s old"]})
        self.assertEqual(stale["decision"], "HOLD")
        self.assertTrue(any("stale" in x for x in stale["reasons"]))

    def test_tick_time_is_authoritative_even_when_flag_is_fresh(self):
        for patch in ({"age_seconds": -0.001}, {"age_seconds": True}, {"time_utc": None},
                      {"time_utc": iso_utc(NOW + .001)}, {"as_of_utc": iso_utc(NOW + .001)},
                      {"time_utc": iso_utc(NOW - 30.001)}, {"as_of_utc": iso_utc(NOW - 2)}):
            with self.subTest(patch=patch):
                self.assertEqual(evaluate(tick=TICK | patch)["decision"], "HOLD")
        self.assertEqual(evaluate(tick=TICK | {"time_utc": iso_utc(NOW-30), "age_seconds":30})["decision"],
                         "RISK_APPROVED")
        self.assertEqual(evaluate(clock=iter([NOW, NOW+30]).__next__)["decision"], "HOLD")

    def test_hold_when_entry_far_from_market(self):
        r = evaluate(entry_price=1.10500, stop_loss_price=1.10300)
        self.assertEqual(r["decision"], "HOLD")
        self.assertTrue(any("from executable price" in x for x in r["reasons"]))

    def test_hold_on_wrong_side_stop_and_stops_level(self):
        self.assertEqual(evaluate(stop_loss_price=1.10100)["decision"], "HOLD")
        tight = evaluate(stop_loss_price=1.10007)  # 5 points < broker minimum 10
        self.assertEqual(tight["decision"], "HOLD")
        self.assertTrue(any("broker minimum" in x for x in tight["reasons"]))

    def test_hold_when_existing_position_has_no_stop(self):
        r = evaluate(existing_position_risks=[25.0, None])
        self.assertEqual(r["decision"], "HOLD")
        self.assertTrue(any("no stop-loss" in x for x in r["reasons"]))

    def test_single_position_even_when_protected_and_hard_cap(self):
        for risk in [0.0, 1.0, 150.0]:
            self.assertEqual(evaluate(existing_position_risks=[risk])["decision"], "HOLD")
        for per, total in [(0.01, 0.02), (0.02, 0.02), (0, 0.01)]:
            cfg = RiskConfig(per_trade_risk_pct=per, max_total_risk_pct=total, costs_per_lot=7, costs_currency="USD")
            self.assertEqual(evaluate(config=cfg)["decision"], "HOLD")
        self.assertEqual(evaluate(account=ACCOUNT | {"equity": float("nan")})["decision"], "HOLD")

    def test_uses_lower_of_balance_and_equity(self):
        r = evaluate(account=ACCOUNT | {"equity": 5_000.0})
        self.assertLessEqual(r["sizing"]["estimated_risk"], 50.0)

    def test_hold_when_min_lot_exceeds_budget(self):
        r = evaluate(account=ACCOUNT | {"balance": 100.0, "equity": 100.0})
        self.assertEqual(r["decision"], "HOLD")
        self.assertTrue(any("minimum volume" in x for x in r["reasons"]))

    def test_hold_when_broker_calculation_or_margin_fails(self):
        self.assertEqual(evaluate(profit_for=lambda v, p: None)["decision"], "HOLD")
        self.assertEqual(evaluate(margin_for=lambda v: None)["decision"], "HOLD")
        self.assertEqual(evaluate(margin_for=lambda v: 1e9)["decision"], "HOLD")

    def test_hold_when_specs_or_currency_missing(self):
        self.assertEqual(evaluate(specs=SPECS | {"eligible_for_trade_analysis": False})["decision"], "HOLD")
        self.assertEqual(evaluate(account=ACCOUNT | {"currency": None})["decision"], "HOLD")

    def test_config_from_env_rejects_garbage(self):
        with mock.patch.dict(os.environ, {"MT5_PER_TRADE_RISK_PCT": "abc"}):
            with self.assertRaises(RiskConfigError):
                RiskConfig.from_env()
        with mock.patch.dict(os.environ, {"MT5_ESTIMATED_COSTS_PER_LOT": "0"}):
            self.assertEqual(RiskConfig.from_env().costs_per_lot, 0.0)


class SymbolConfigTests(unittest.TestCase):
    CLEAN = {k: "" for k in ("MT5_MAX_SPREAD_POINTS", "MT5_SLIPPAGE_POINTS", "MT5_MAX_ENTRY_DEVIATION_POINTS",
                             "MT5_MAX_SPREAD_POINTS_BTCUSD", "MT5_ESTIMATED_COSTS_PER_LOT_XAUUSD",
                             "MT5_ESTIMATED_COSTS_PER_LOT_BTCUSD_R")}

    def test_fx_keeps_global_point_limits(self):
        with mock.patch.dict(os.environ, self.CLEAN | {"MT5_ESTIMATED_COSTS_PER_LOT": "7"}):
            c = RiskConfig.for_symbol("EURUSD", 0.00001)
        self.assertEqual((c.max_spread_points, c.slippage_points, c.costs_per_lot), (30.0, 10.0, 7.0))

    def test_gold_and_bitcoin_limits_follow_price_not_points(self):
        with mock.patch.dict(os.environ, self.CLEAN):
            gold2 = RiskConfig.for_symbol("XAUUSD", 0.01)
            gold3 = RiskConfig.for_symbol("XAUUSDm", 0.001)
            btc = RiskConfig.for_symbol("BTCUSD", 0.01)
        self.assertEqual(gold2.max_spread_points, 50)     # 0.50 USD
        self.assertEqual(gold3.max_spread_points, 500)    # same 0.50 USD on a 3-digit quote
        self.assertEqual(btc.max_spread_points, 5000)     # 50 USD
        self.assertEqual(btc.max_entry_deviation_points, 10000)

    def test_desk_btc_cent_distance_is_price_based_and_opt_in(self):
        key = 'MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC'
        with mock.patch.dict(os.environ, {}, clear=True):
            symbols = ('BTCUSDc', 'BTCUSD', 'BTCUSD.r', 'XAUUSDc', 'EURUSDc', 'GBPUSDc')
            baseline = {s: RiskConfig.for_symbol(s, .01) for s in symbols}
            self.assertEqual(baseline['BTCUSDc'].max_entry_deviation_points, 10000)
            os.environ[key] = '500'
            self.assertEqual(RiskConfig.for_symbol('BTCUSDc', .01), baseline['BTCUSDc'])
            os.environ[key] = '250'
            for symbol in symbols[1:]:
                self.assertEqual(RiskConfig.for_symbol(symbol, .01), baseline[symbol])
            for point, limit in ((.01, 25000), (.001, 250000)):
                cfg = RiskConfig.for_symbol('BTCUSDc', point)
                self.assertEqual(cfg.max_entry_deviation_points, limit)
                self.assertEqual((cfg.max_spread_points * point, cfg.slippage_points * point), (50, 30))
            os.environ['MT5_MAX_ENTRY_DEVIATION_POINTS_BTCUSDC'] = '9000'
            self.assertEqual(RiskConfig.for_symbol('BTCUSDc', .01).max_entry_deviation_points, 9000)

    def test_per_symbol_settings_override_and_costs_must_be_per_symbol(self):
        env = self.CLEAN | {"MT5_ESTIMATED_COSTS_PER_LOT": "7", "MT5_MAX_SPREAD_POINTS_BTCUSD": "3000",
                            "MT5_ESTIMATED_COSTS_PER_LOT_BTCUSD_R": "12"}
        with mock.patch.dict(os.environ, env):
            btc = RiskConfig.for_symbol("BTCUSD", 0.01)
            btc_r = RiskConfig.for_symbol("BTCUSD.r", 0.01)
            gold = RiskConfig.for_symbol("XAUUSD", 0.01)
        self.assertEqual(btc.max_spread_points, 3000)
        self.assertIsNone(btc.costs_per_lot)  # the FX cost allowance is not reused for bitcoin
        self.assertEqual(btc_r.costs_per_lot, 12.0)
        self.assertIsNone(gold.costs_per_lot)
        self.assertEqual(gold.costs_setting, "MT5_ESTIMATED_COSTS_PER_LOT_XAUUSD")


if __name__ == "__main__":
    unittest.main()
