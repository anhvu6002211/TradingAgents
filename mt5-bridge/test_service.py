"""B (account), C/D (EURUSD/GBPUSD specs), I (positions) and the unified agent snapshot."""
import os
import unittest
from copy import deepcopy
from types import SimpleNamespace as NS
from unittest import mock

from bridge_service import Mt5Service
from fake_mt5 import NOW_UTC, FakeMt5, last_open, make_rates
from mt5_connection import Mt5Connection, Mt5ConnectionError

ENV = {"MT5_ALLOWED_SYMBOLS": "EURUSD,GBPUSD", "MT5_ESTIMATED_COSTS_PER_LOT": "7", "MT5_COSTS_CURRENCY": "USD"}


def build(fake):
    conn = Mt5Connection(loader=lambda: fake, terminal_path="", clock=lambda: NOW_UTC,
                         sleep=lambda _s: None, max_attempts=1)
    return Mt5Service(conn, clock=lambda: NOW_UTC)


def seed_rates(fake, symbol):
    for tf_const, seconds in ((fake.TIMEFRAME_H4, 14400), (fake.TIMEFRAME_H1, 3600), (fake.TIMEFRAME_M15, 900)):
        fake.rates[(symbol, tf_const)] = make_rates(last_closed_open_utc=last_open(NOW_UTC, seconds),
                                                    timeframe_s=seconds, count=120)


@mock.patch.dict(os.environ, ENV)
class ServiceTests(unittest.TestCase):
    def setUp(self):
        os.environ.pop("MT5_SERVER_UTC_OFFSET_HOURS", None)
        self.fake = FakeMt5(NOW_UTC)
        for s in ("EURUSD", "GBPUSD"):
            seed_rates(self.fake, s)
        self.svc = build(self.fake)

    def test_fx_m15_gap_requires_one_complete_consistent_reread(self):
        # UTC 21:45 -> 22:15, reproducing the missing 22:00 bar.
        rows = self.fake.rates['GBPUSD', self.fake.TIMEFRAME_M15][-66:-1]
        idx = next(i for i, row in enumerate(rows) if (row['time'] - 7200) % 86400 == 22 * 3600)
        first = rows[:idx] + rows[idx + 1:]
        conflict = deepcopy(rows)
        conflict[2]['tick_volume'] += 1
        stale = [dict(row, time=row['time'] - 900) for row in rows]
        duplicate = rows[:idx] + [rows[idx-1]] + rows[idx+1:]
        for retry in (None, first, conflict, stale, duplicate, RuntimeError('history unavailable'), rows):
            with self.subTest(case=type(retry).__name__), mock.patch.object(
                    self.fake, 'copy_rates_from_pos', side_effect=[first, retry]) as read:
                result = self.svc.closed_candles('GBPUSD', 'M15', 64)
                self.assertEqual(read.call_args_list, [mock.call('GBPUSD', self.fake.TIMEFRAME_M15, 1, n)
                                                       for n in (64, 65)])
                self.assertEqual(result['count'], 64)
                q = result['quality']
                if retry is rows:
                    self.assertTrue(q['valid'])
                    self.assertEqual(q['missing_bars_intraweek'], 0)
                    self.assertTrue(result['candles'][idx - 1]['time_utc'].endswith('T22:00:00Z'))
                else:
                    self.assertEqual(q['missing_bars_intraweek'], 1)
                    self.assertEqual(q['gap_details'][0]['kind'], 'MISSING_BARS')

    def test_persistent_m15_gap_reads_exact_server_interval_without_splicing(self):
        symbol, tf = 'GBPUSD', self.fake.TIMEFRAME_M15
        original = self.fake.rates[symbol, tf]
        complete = original[-66:-1]
        idx = next(i for i, row in enumerate(complete) if row['time'] % 86400 == 0)
        self.fake.rates[symbol, tf] = [row for row in original if row != complete[idx]]
        conflict = deepcopy(complete)
        conflict[1]['close'] = conflict[1]['open']
        invalid = deepcopy(complete)
        invalid[idx]['high'] = 0
        for case, response in [('absent', None), ('still missing', complete[:idx] + complete[idx+1:]),
                               ('changed', conflict), ('invalid', invalid), ('older', original[-67:-2]),
                               ('forming', original[-65:]), ('error', OSError('history unavailable')),
                               ('complete', complete)]:
            with self.subTest(case=case), mock.patch.object(
                    self.fake, 'copy_rates_range', create=True, side_effect=[response]) as read:
                snapshot = self.svc.market_snapshot(symbol)
                read.assert_called_once()
                name, period, start, end = read.call_args.args
                self.assertEqual((name, period), (symbol, tf))
                self.assertEqual((start.timestamp(), end.timestamp()),
                                 (complete[0]['time'], complete[-1]['time']))
                frame = snapshot['timeframes']['M15']
                self.assertEqual(len(frame['rows']), 64)
                if case == 'complete':
                    self.assertTrue(snapshot['analysis_allowed'], snapshot['hold_reasons'])
                    self.assertEqual(frame['quality']['missing_bars_intraweek'], 0)
                    self.assertTrue(frame['rows'][idx-1][0].endswith('T22:00:00Z'))
                    self.assertEqual(frame['rows'][idx-1][4], complete[idx]['close'])
                else:
                    self.assertFalse(snapshot['analysis_allowed'])
                    self.assertEqual(frame['quality']['missing_bars_intraweek'], 1)
                    self.assertIn('M15 data gap', ' '.join(snapshot['hold_reasons']))

    # B
    def test_account_snapshot(self):
        a = self.svc.account_snapshot()
        for key in ("balance", "equity", "margin", "margin_free", "margin_level_pct", "currency", "broker", "server"):
            self.assertIn(key, a)
        self.assertEqual(a["currency"], "USD")
        self.assertNotIn("login", a)
        self.assertIn("as_of_utc", a)
        self.assertIn("source", a)

    def test_disconnected_terminal_raises_instead_of_fabricating(self):
        self.fake.init_ok = False
        self.fake.init_error = (-10003, "IPC initialize failed")
        with self.assertRaises(Mt5ConnectionError):
            self.svc.account_snapshot()

    # C / D
    def test_eurusd_and_gbpusd_specs(self):
        for symbol, base in (("EURUSD", "EUR"), ("GBPUSD", "GBP")):
            with self.subTest(symbol=symbol):
                s = self.svc.symbol_specs(symbol)
                self.assertTrue(s["eligible_for_trade_analysis"], s["eligibility_problems"])
                self.assertEqual(s["currency_base"], base)
                self.assertEqual(s["currency_profit"], "USD")
                for key in ("currency_margin", "digits", "point", "trade_tick_size", "trade_tick_value",
                            "trade_contract_size", "volume_min", "volume_max", "volume_step",
                            "trade_stops_level", "trade_freeze_level", "trade_mode"):
                    self.assertIsNotNone(s[key], key)

    def test_missing_critical_spec_makes_symbol_ineligible(self):
        self.fake.symbols["EURUSD"].trade_tick_value = 0.0
        s = self.svc.symbol_specs("EURUSD")
        self.assertFalse(s["eligible_for_trade_analysis"])
        self.assertTrue(any("trade_tick_value" in p for p in s["eligibility_problems"]))

    def test_symbol_outside_allowlist_is_blocked_but_specs_inspectable(self):
        # ENV allows only EURUSD,GBPUSD here.
        s = self.svc.symbol_specs("XAUUSD")
        self.assertFalse(s["analysis_enabled"])
        self.assertFalse(s["eligible_for_trade_analysis"])
        with self.assertRaises(ValueError):
            self.svc.closed_candles("XAUUSD", "H1", 20)
        with self.assertRaises(ValueError):
            self.svc.position_size("XAUUSD", "buy", 2000.0, 1990.0)

    def test_unknown_symbol_is_an_error(self):
        with mock.patch.dict(os.environ, {"MT5_ALLOWED_SYMBOLS": "EURUSD,NOPE"}):
            with self.assertRaises(RuntimeError):
                self.svc.tick("NOPE")

    # I
    def test_open_positions_with_and_without_stop_loss(self):
        self.fake.positions = [
            NS(ticket=1, symbol="EURUSD", type=0, volume=0.10, price_open=1.1000, price_current=1.1010,
               sl=1.0950, tp=1.1100, profit=10.0, swap=-0.5, magic=0),
            NS(ticket=2, symbol="GBPUSD", type=1, volume=0.05, price_open=1.2700, price_current=1.2690,
               sl=0.0, tp=0.0, profit=5.0, swap=0.0, magic=0),
        ]
        self.fake.deals = {1: [NS(commission=-0.35, fee=0.0)], 2: [NS(commission=-0.17, fee=0.0)]}
        p = self.svc.open_positions()
        self.assertEqual(p["count"], 2)
        first, second = p["positions"]
        self.assertEqual(first["direction"], "BUY")
        self.assertAlmostEqual(first["risk_to_stop_account_currency"], 50.0)
        self.assertAlmostEqual(first["commission"], -0.35)
        self.assertEqual(second["direction"], "SELL")
        self.assertIsNone(second["stop_loss"])
        self.assertFalse(second["risk_known"])
        self.assertIsNone(second["risk_to_stop_account_currency"])  # unknown, never zero
        self.assertEqual(p["unknown_risk_count"], 1)
        self.assertTrue(any("NO STOP-LOSS" in w for w in p["warnings"]))

    # Snapshot for the agents
    def test_market_snapshot_allows_analysis_when_data_is_clean(self):
        snap = self.svc.market_snapshot("EURUSD")
        self.assertTrue(snap["analysis_allowed"], snap["hold_reasons"])
        self.assertEqual(set(snap["timeframes"]), {"H4", "H1", "M15"})
        self.assertEqual(len(snap["timeframes"]["H1"]["rows"]), 72)
        self.assertTrue(snap["timeframes"]["M15"]["rows"][-1][0].endswith("Z"))
        self.assertIn("source", snap)
        self.assertIn("as_of_utc", snap)

    def test_market_snapshot_holds_on_stale_tick(self):
        self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, 12, age_s=120)
        snap = self.svc.market_snapshot("EURUSD")
        self.assertFalse(snap["analysis_allowed"])
        self.assertTrue(any("tick" in r for r in snap["hold_reasons"]))

    def test_market_snapshot_holds_on_wide_spread(self):
        self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, 80, age_s=1)
        snap = self.svc.market_snapshot("EURUSD")
        self.assertFalse(snap["analysis_allowed"])
        self.assertTrue(any("spread" in r for r in snap["hold_reasons"]))

    def test_market_snapshot_holds_when_market_closed(self):
        for s in ("EURUSD", "GBPUSD"):
            self.fake.ticks[s] = self.fake.make_tick(1.1, 12, age_s=2 * 86400)
        snap = self.svc.market_snapshot("EURUSD")
        self.assertFalse(snap["analysis_allowed"])

    @mock.patch.dict(os.environ, {"MT5_MAX_SPREAD_POINTS_EURUSD": "22"})
    def test_poll_and_snapshot_agree_on_symbol_spread_limit_and_recovery(self):
        for spread in (23, 22, 12):
            with self.subTest(spread=spread):
                self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, spread, age_s=1)
                poll = self.svc.poll_state(["EURUSD"])["symbols"]["EURUSD"]
                snap = self.svc.market_snapshot("EURUSD")
                self.assertTrue(poll["tick_fresh"])
                self.assertEqual(poll["problems"], snap["hold_reasons"])
                self.assertEqual(not poll["problems"], spread <= 22)

    def test_bad_quote_is_isolated_from_other_symbols(self):
        for field, value in (("bid", float("nan")), ("ask", float("inf")), ("point", float("inf"))):
            with self.subTest(field=field):
                target = self.fake.symbols if field == "point" else self.fake.ticks
                with mock.patch.object(target["EURUSD"], field, value):
                    state = self.svc.poll_state(["EURUSD", "GBPUSD"])["symbols"]
                    self.assertFalse(state["EURUSD"]["ok"])
                    self.assertTrue(state["GBPUSD"]["ok"])
                    self.assertFalse(state["GBPUSD"]["problems"])

    def test_poll_state(self):
        state = self.svc.poll_state(["EURUSD", "GBPUSD"])
        self.assertTrue(state["symbols"]["EURUSD"]["ok"])
        self.assertEqual(state["symbols"]["EURUSD"]["last_closed_h1_open_utc"], "2026-12-09T09:00:00Z")
        self.fake.rates.pop(("GBPUSD", self.fake.TIMEFRAME_H1))
        self.assertFalse(self.svc.poll_state(["GBPUSD"])["symbols"]["GBPUSD"]["ok"])

    def test_position_size_end_to_end_with_simulated_terminal(self):
        tick = self.fake.ticks["EURUSD"]
        r = self.svc.position_size("EURUSD", "buy", tick.ask, round(tick.ask - 0.0020, 5))
        self.assertEqual(r["decision"], "RISK_APPROVED", r["reasons"])
        self.assertLessEqual(r["sizing"]["estimated_risk"], 100.0)
        self.assertEqual(r["account_currency"], "USD")


class MarketContextTests(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ, ENV)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("MT5_SERVER_UTC_OFFSET_HOURS", None)
        self.fake = FakeMt5(NOW_UTC)
        seed_rates(self.fake, "EURUSD")
        self.svc = build(self.fake)

    def test_clean_context_is_available_and_wraps_snapshot(self):
        ctx = self.svc.market_context("EURUSD", counts={"M15": 48})
        self.assertTrue(ctx["analysis_allowed"], ctx["hold_reasons"])
        analysis = ctx["market_context"]
        self.assertEqual(analysis["symbol"], ctx["symbol"])
        self.assertEqual(analysis["as_of_utc"], ctx["as_of_utc"])
        self.assertEqual(analysis["m15_profile"]["bars"], 48)

    def test_upstream_hold_is_unavailable_and_engine_not_called(self):
        self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, 12, age_s=120)
        with mock.patch("bridge_service.build_market_context") as engine:
            ctx = self.svc.market_context("EURUSD")
        engine.assert_not_called()
        self.assertFalse(ctx["analysis_allowed"])
        self.assertEqual(ctx["market_context"], {"status": "UNAVAILABLE", "reason": "UPSTREAM_HOLD"})

    def test_market_context_does_not_mutate_market_snapshot(self):
        snapshot = self.svc.market_snapshot("EURUSD")
        before = deepcopy(snapshot)
        with mock.patch.object(self.svc, "market_snapshot", return_value=snapshot) as fetch:
            ctx = self.svc.market_context("EURUSD")
        fetch.assert_called_once_with("EURUSD", None)
        self.assertEqual(snapshot, before)
        self.assertEqual({k: v for k, v in ctx.items() if k != "market_context"}, before)

    def test_invalid_context_preserves_snapshot_verdict(self):
        snapshot = self.svc.market_snapshot("EURUSD")
        snapshot["timeframes"]["M15"]["rows"][-1][5] = -1
        with mock.patch.object(self.svc, "market_snapshot", return_value=snapshot):
            ctx = self.svc.market_context("EURUSD")
        self.assertTrue(ctx["analysis_allowed"])
        self.assertEqual(ctx["market_context"], {"status": "UNAVAILABLE", "reason": "INVALID_DATA"})


METAL_CRYPTO_ENV = {
    "MT5_COSTS_CURRENCY": "USD",
    "MT5_ALLOWED_SYMBOLS": "EURUSD,GBPUSD,XAUUSD,BTCUSD",
    "MT5_ESTIMATED_COSTS_PER_LOT": "7",
    "MT5_ESTIMATED_COSTS_PER_LOT_XAUUSD": "7",
    "MT5_ESTIMATED_COSTS_PER_LOT_BTCUSD": "10",
}


def daily_break_rates(symbol_fake, symbol, tf_const, seconds, break_hours=1):
    """Contiguous Tuesday-Wednesday bars with one daily break (gold's ~1 h close) removed."""
    rows = make_rates(last_closed_open_utc=last_open(NOW_UTC, seconds), timeframe_s=seconds, count=120)
    drop = (break_hours * 3600) // seconds
    del rows[-30:-30 + drop]  # inside the newest 64 bars the snapshot reads, and not on a weekend
    symbol_fake.rates[(symbol, tf_const)] = rows


@mock.patch.dict(os.environ, METAL_CRYPTO_ENV)
class MetalCryptoTests(unittest.TestCase):
    def setUp(self):
        os.environ.pop("MT5_SERVER_UTC_OFFSET_HOURS", None)
        self.fake = FakeMt5(NOW_UTC)
        for s in ("EURUSD", "GBPUSD", "XAUUSD", "BTCUSD"):
            seed_rates(self.fake, s)
        self.svc = build(self.fake)

    def test_default_allowlist_includes_gold_and_bitcoin(self):
        with mock.patch.dict(os.environ, {"MT5_ALLOWED_SYMBOLS": ""}):
            self.assertEqual(self.svc.health()["enabled_symbols"], ["EURUSD", "GBPUSD", "XAUUSD", "BTCUSD"])

    @mock.patch.dict(os.environ, {'MT5_ALLOWED_SYMBOLS': 'BTCUSD,ETHUSDc',
                                  'MT5_ESTIMATED_COSTS_PER_LOT_ETHUSDC': '10', 'MT5_COSTS_CURRENCY': 'USD'})
    def test_cent_ether_is_crypto_and_isolated_from_missing_quotes(self):
        symbol = 'ETHUSDc'
        poll = self.svc.poll_state()['symbols']
        self.assertTrue(poll['BTCUSD']['ok'])
        self.assertFalse(poll[symbol]['ok'])
        info = deepcopy(self.fake.symbols['BTCUSD'])
        info.name, info.currency_base, info.currency_margin = symbol, 'ETH', 'ETH'
        self.fake.symbols[symbol] = info
        self.fake.ticks[symbol] = self.fake.make_tick(3000, 100, age_s=1, point=0.01)
        seed_rates(self.fake, symbol)
        self.assertEqual(self.svc.market_snapshot(symbol)['asset_class'], 'crypto')
        self.assertEqual(self.svc.poll_state()['symbols'][symbol]['fee_check']['status'], 'OK')
        self.assertFalse(self.fake.forbidden_calls)

    def test_bitcoin_weekend_outage_is_not_an_fx_weekly_close(self):
        # The fixture ends on Wednesday. Remove a full Sunday inside the H4 snapshot.
        for symbol in ("BTCUSD", "EURUSD"):
            rows = self.fake.rates[(symbol, self.fake.TIMEFRAME_H4)]
            rows[:] = [row for row in rows if (row["time"] // 86400 + 3) % 7 != 6]
            snap = self.svc.market_snapshot(symbol)
            quality = snap["timeframes"]["H4"]["quality"]
            self.assertEqual(quality["valid"], symbol == "EURUSD", quality)
            self.assertEqual(snap["analysis_allowed"], symbol == "EURUSD", snap["hold_reasons"])

    def test_gold_and_bitcoin_snapshots_use_their_own_spread_limits(self):
        for symbol, limit in (("XAUUSD", 50), ("BTCUSD", 5000)):
            with self.subTest(symbol=symbol):
                snap = self.svc.market_snapshot(symbol)
                self.assertTrue(snap["analysis_allowed"], snap["hold_reasons"])
                self.assertEqual(snap["limits_points"]["max_spread"], limit)
                self.assertNotEqual(snap["asset_class"], "fx")

    @mock.patch.dict(os.environ, {
        'MT5_ALLOWED_SYMBOLS': 'BTCUSDc', 'MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC': '250',
        'MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDC': '10', 'MT5_COSTS_CURRENCY': 'USD',
        'MT5_PER_TRADE_RISK_PCT': '0.01', 'MT5_MAX_TOTAL_RISK_PCT': '0.01',
    }, clear=True)
    def test_btc_cent_entry_distance_boundary(self):
        symbol = 'BTCUSDc'
        self.fake.symbols[symbol] = self.fake.symbols['BTCUSD']
        self.fake.ticks[symbol] = tick = self.fake.ticks['BTCUSD']
        seed_rates(self.fake, symbol)
        self.assertEqual(self.svc.market_snapshot(symbol)['limits_points']['max_entry_deviation'], 25000)
        for side, price, sign in [('buy', tick.ask, 1), ('sell', tick.bid, -1)]:
            for distance in (250, 250.01, 455.46):
                with self.subTest(side=side, distance=distance):
                    entry = price + sign * distance
                    result = self.svc.position_size(symbol, side, entry, entry - sign * 1000)
                    near = next(c for c in result['checks'] if c['check'] == 'entry_near_market')
                    self.assertEqual(near['passed'], distance <= 250)
                    if distance <= 250:
                        self.assertEqual(result['decision'], 'RISK_APPROVED', result['reasons'])
                        self.assertLessEqual(result['sizing']['estimated_risk'], self.fake.account.equity * .01)
                    else:
                        self.assertEqual(result['decision'], 'HOLD')

    def test_bitcoin_spread_above_its_limit_holds(self):
        self.fake.ticks["BTCUSD"] = self.fake.make_tick(90000.0, 6000, age_s=1, point=0.01)  # 60 USD
        snap = self.svc.market_snapshot("BTCUSD")
        self.assertFalse(snap["analysis_allowed"])
        self.assertTrue(any("spread" in r for r in snap["hold_reasons"]))

    def test_gold_daily_break_is_not_missing_data_but_fx_gap_is(self):
        for tf_const, seconds in ((self.fake.TIMEFRAME_H1, 3600), (self.fake.TIMEFRAME_M15, 900)):
            daily_break_rates(self.fake, "XAUUSD", tf_const, seconds)
            daily_break_rates(self.fake, "EURUSD", tf_const, seconds)
        gold = self.svc.market_snapshot("XAUUSD")
        self.assertTrue(gold["analysis_allowed"], gold["hold_reasons"])
        self.assertEqual(gold["timeframes"]["M15"]["quality"]["session_breaks"], 1)
        fx = self.svc.closed_candles("EURUSD", "M15", 120)
        self.assertEqual(fx["quality"]["missing_bars_intraweek"], 4)

    def test_position_size_for_gold_and_bitcoin(self):
        for symbol, stop_distance in (("XAUUSD", 10.0), ("BTCUSD", 500.0)):
            with self.subTest(symbol=symbol):
                tick = self.fake.ticks[symbol]
                r = self.svc.position_size(symbol, "buy", tick.ask, round(tick.ask - stop_distance, 2))
                self.assertEqual(r["decision"], "RISK_APPROVED", r["reasons"])
                self.assertLessEqual(r["sizing"]["estimated_risk"], 100.0)
                self.assertGreater(r["volume"], 0)

    def test_gold_without_its_own_cost_setting_holds(self):
        with mock.patch.dict(os.environ, {"MT5_ESTIMATED_COSTS_PER_LOT_XAUUSD": ""}):
            tick = self.fake.ticks["XAUUSD"]
            r = self.svc.position_size("XAUUSD", "buy", tick.ask, round(tick.ask - 10.0, 2))
        self.assertEqual(r["decision"], "HOLD")
        self.assertTrue(any("MT5_ESTIMATED_COSTS_PER_LOT_XAUUSD" in x for x in r["reasons"]))


if __name__ == "__main__":
    unittest.main()
