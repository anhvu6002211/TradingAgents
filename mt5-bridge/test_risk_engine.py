import unittest

from risk_engine import calculate_position_size


BASE = dict(
    balance=1000, per_trade_risk_pct=0.01, max_total_risk_pct=0.02,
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
        result = calculate_position_size(**(BASE | {"existing_position_risks": [19.5]}))
        self.assertFalse(result["approved"])
        self.assertIn("total-risk", result["reason"])

    def test_fails_closed_for_unknown_existing_risk(self):
        result = calculate_position_size(**(BASE | {"existing_position_risks": [None]}))
        self.assertFalse(result["approved"])
        self.assertIn("unknown", result["reason"])

    def test_rejects_invalid_specs(self):
        with self.assertRaises(ValueError):
            calculate_position_size(**(BASE | {"volume_step": 0}))


if __name__ == "__main__":
    unittest.main()
