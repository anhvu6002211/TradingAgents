"""Synthetic only: no terminal, provider or order transport."""
import os
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import test_live_entry as entries
from live_entry import portfolio_worker_symbols
from order_exec import LiveEntry, OrderRejectedError
from risk_engine import portfolio_mode, portfolio_available, portfolio_roster, PORTFOLIO_SYMBOLS
from scanner_preflight import structural_stop
from scanner_shadow import snapshot, candidate, base, score
from symbols import SCANNER_DESK_SYMBOLS
from test_scanner_recovery import Source, ReadOnlyMt5, END, recovery
from test_service import seed_rates


class ScannerPortfolio(unittest.TestCase):
    symbol = 'AUDUSDc'

    def setUp(self):
        f = self.case = entries.LiveEntryTests()
        self.addCleanup(f.doCleanups)
        f.setUp()
        mt = self.mt = f.fake
        mt.account.currency = 'VNC'
        os.environ.update(MT5_DESK_PORTFOLIO='four-top1-v1', MT5_MAX_TOTAL_RISK_PCT='0.04',
                          MT5_PER_TRADE_RISK_PCT='0.01', MT5_ALLOWED_SYMBOLS=','.join(SCANNER_DESK_SYMBOLS),
                          MT5_ESTIMATED_COSTS_PER_LOT_AUDUSDC='7', MT5_COSTS_CURRENCY='VNC',
                          DESK_TOP1_WORKER_SYMBOL=self.symbol)
        mt.symbols[self.symbol] = NS(**(vars(mt.symbols['EURUSD']) | dict(
            name=self.symbol, currency_base='AUD', currency_margin='AUD')))
        mt.ticks[self.symbol] = mt.make_tick(1.10, 8, age_s=1)
        seed_rates(mt, self.symbol)
        # Last row is forming. The pivot at -4 has two closed confirmations.
        self.bars = mt.rates[self.symbol, mt.TIMEFRAME_M15]
        self.bars[-4]['low'] = 1.099
        self.params = f.params | dict(symbol=self.symbol, entry_price=mt.ticks[self.symbol].ask,
                                      stop_loss=1.098, take_profit=1.12)
        self.live = LiveEntry(mt, f.service, (*f.pin[:2], 'VNC'), f.authorize)

    def test_exact_pin_and_book(self):
        target = lambda: portfolio_worker_symbols(os.environ, ['--live-plan'])
        self.assertTrue(portfolio_mode())
        self.assertEqual(len(set(portfolio_roster()) - set(PORTFOLIO_SYMBOLS)), 23)
        self.assertEqual(target(), (self.symbol,))
        self.assertTrue(portfolio_available(self.symbol, ['BTCUSDc', 'GBPUSDc']))
        for book in ([self.symbol], ['XAGUSDc'], ['EURUSDc'] * 2, PORTFOLIO_SYMBOLS):
            self.assertFalse(portfolio_available(self.symbol, book))
        for wrong in ('ETHUSDc', 'XAGUSDc', 'OTHER', ''):
            with patch.dict(os.environ, DESK_TOP1_WORKER_SYMBOL=wrong), self.assertRaises(SystemExit):
                target()
        for name in ('MT5_PER_TRADE_RISK_PCT', 'MT5_MAX_TOTAL_RISK_PCT', 'MT5_ALLOWED_SYMBOLS'):
            with patch.dict(os.environ, {name: '0.05'}), self.assertRaises(SystemExit):
                target()

    def test_one_mock_fill(self):
        self.live.open(**self.params)
        self.assertEqual(len(self.mt.sent), 1)
        self.assertEqual(self.mt.sent[0]['symbol'], self.symbol)
        self.assertEqual(self.mt.sent[0]['sl'], self.params['stop_loss'])
        self.assertEqual(self.mt.sent[0]['volume'], self.params['volume'])

    def test_one_confirmation_is_not_a_pivot(self):
        self.bars[-4]['low'] = 1.1112
        self.bars[-3]['low'] = 1.099
        with self.assertRaisesRegex(OrderRejectedError, 'scanner_structural_stop'):
            self.live.open(**self.params)
        self.assertEqual(self.mt.sent, [])

    def test_sell_stop_above_confirmed_high(self):
        bars = [NS(high=x) for x in (10, 11, 12, 11, 10)]
        self.assertTrue(structural_stop(bars, 'sell', 12.01, .01))
        self.assertFalse(structural_stop(bars, 'sell', 12, .01))
        self.assertFalse(structural_stop(bars, 'sell', 12.015, .01))
        self.assertFalse(structural_stop(bars + [NS(high=13)], 'sell', 13.01, .01))

    def test_missing_symbol_fee_never_uses_global_default(self):
        del os.environ['MT5_ESTIMATED_COSTS_PER_LOT_AUDUSDC']
        os.environ['MT5_ESTIMATED_COSTS_PER_LOT'] = '0'
        self.assertEqual(self.case.service.fee_check(self.symbol, 'VNC')['status'], 'BLOCKED')
        with self.assertRaises(OrderRejectedError):
            self.live.open(**self.params)
        self.assertEqual(self.mt.sent, [])

    def test_contract_changed_after_authorization(self):
        def change():
            self.mt.symbols[self.symbol].trade_contract_size *= 0.9
            return True
        self.case.authorize.side_effect = change
        with self.assertRaisesRegex(OrderRejectedError, 'scanner_contract'):
            self.live.open(**self.params)
        self.assertEqual(self.mt.sent, [])

    def test_scanner_spread_stricter_than_general_fx_limit(self):
        self.mt.ticks[self.symbol] = self.mt.make_tick(1.10, 12, age_s=1)
        with self.assertRaisesRegex(OrderRejectedError, 'scanner_spread'):
            self.live.open(**self.params)
        self.assertEqual(self.mt.sent, [])


class RelaxedSelector(unittest.TestCase):
    def test_neutral_h4_requires_directional_structure_and_no_conflict(self):
        api = ReadOnlyMt5(Source())
        market = snapshot(api, 'NZDJPYc', END)
        features = base._features(market, END)
        states = features[0]['regime']
        for h4 in ('RANGING', 'UNCLEAR'):
            states['H4'] = h4
            self.assertIsNone(candidate(market, END, features))
            self.assertEqual(candidate(market, END, features, True)[1], 1)
        states['M15'] = 'TRENDING_DOWN'
        self.assertIsNone(candidate(market, END, features, True))
        states.update(M15='TRENDING_UP', H4='VOLATILE')
        self.assertIsNone(candidate(market, END, features, True))

    def test_exact_score_boundary(self):
        for n in (59, 60, 69, 70):
            for relaxed in (True, False):
                row = {'score': n, 'reason': 'LOW_SCORE' if n < 70 else None}
                with patch.object(base, '_score'):
                    score(row, 1, 0, {}, relaxed)
                self.assertEqual(row['reason'] is None, n >= (60 if relaxed else 70))

    def test_extra_contracts_excluded_and_primary_not_selected(self):
        data = recovery.observe(ReadOnlyMt5(Source()), dict(scan=True, focused=True, relaxed=True, quotes=[]), now=lambda: END)
        self.assertTrue(data['rows'])
        self.assertEqual({d['symbol'] for d in data['diagnostics'] if d['reason']=='OUTSIDE_ROSTER'}, {'ETHUSDc', 'XAGUSDc'})
        self.assertTrue(all(r['symbol'] not in PORTFOLIO_SYMBOLS and r['score'] >= 60 and r['rr'] >= 1.2 for r in data['rows']))
