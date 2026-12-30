"""Offline portfolio limits and broker invariants; no MT5 package or terminal."""
import os
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch
import test_live_entry as entries
import test_live_management as managers
from risk_engine import calculate_position_size, portfolio_available, PORTFOLIO_SYMBOLS
from order_exec import LiveEntry, OrderRejectedError
from test_service import seed_rates


def enable():
    os.environ.update(MT5_DESK_PORTFOLIO='four-v1', MT5_MAX_TOTAL_RISK_PCT='0.04',
                      MT5_PER_TRADE_RISK_PCT='0.01', MT5_READONLY_ACCOUNT='real',
                      MT5_ALLOWED_SYMBOLS=','.join((*PORTFOLIO_SYMBOLS, 'ETHUSDc')))
    for s in PORTFOLIO_SYMBOLS:
        os.environ['MT5_ESTIMATED_COSTS_PER_LOT_' + s.upper()] = '7'


def size(risks, **overrides):
    return calculate_position_size(**(dict(balance=1000, per_trade_risk_pct=.01, max_total_risk_pct=.04,
        portfolio=True, existing_position_risks=risks, loss_per_lot=100, costs_per_lot=0,
        volume_min=.01, volume_max=10, volume_step=.01) | overrides))


class PortfolioTests(unittest.TestCase):
    def test_budget_and_occupancy(self):
        opened = {}
        for symbol in PORTFOLIO_SYMBOLS:
            self.assertTrue(portfolio_available(symbol, list(opened)))
            result = size(list(opened.values()))
            self.assertTrue(result['approved'])
            self.assertEqual(result['estimated_risk'], 10)
            opened[symbol] = result['estimated_risk']
            self.assertFalse(portfolio_available(symbol, list(opened)))
        self.assertEqual(result['combined_risk'], 40)
        self.assertFalse(size([10]*4)['approved'])
        self.assertFalse(portfolio_available('ETHUSDc', []))
        self.assertFalse(portfolio_available('BTCUSDc', ['EURUSDc']*2))
        self.assertFalse(size([20, 11, 9.2])['approved'])
        self.assertFalse(size([10, 10, 19.5])['approved'])
        self.assertTrue(size([12, 10, 11])['approved'])
        self.assertEqual(size([12, 10, 11])['estimated_risk'], 7)
        for invalid in (None, -1, True, float('inf'), float('nan')):
            self.assertFalse(size([invalid])['approved'])
        with self.assertRaises(ValueError):
            size([], per_trade_risk_pct=.0101)
        with self.assertRaises(ValueError):
            size([], portfolio=False)
        self.assertFalse(size([], max_total_risk_pct=.0401)['approved'])

    def fixture(self, cls):
        case = cls()
        self.addCleanup(case.doCleanups)
        case.setUp()
        enable()
        return case

    def test_real_engine_four_mock_fills_and_duplicate(self):
        f = self.fixture(entries.LiveEntryTests)
        mt = f.fake
        for i, symbol in enumerate(PORTFOLIO_SYMBOLS):
            mt.symbols[symbol] = NS(**(vars(mt.symbols['EURUSD']) | dict(name=symbol, filling_mode=1)))
            mt.ticks[symbol] = mt.make_tick(1.10, 10, age_s=1)
            seed_rates(mt, symbol)
            entry = mt.ticks[symbol].ask
            # Fake contract uses FX point units for all four symbols.
            os.environ['MT5_SLIPPAGE_POINTS_' + symbol.upper()] = '10'
            risk = f.service.position_size(symbol, 'buy', entry, 1.098)
            self.assertTrue(risk['approved'], (symbol, risk['reasons']))
            self.assertLessEqual(risk['sizing']['combined_risk'], .04 * min(risk['balance'], risk['equity']))
            mt.result.order = 100 + i
            live = LiveEntry(mt, f.service, f.pin, f.authorize)
            live.open(**(f.params | dict(symbol=symbol,entry_price=entry,stop_loss=1.098, take_profit=1.11,
                                         volume=risk['volume'])))
            mt.deals[mt.result.order] = [NS(commission=0., fee=0.)]
            self.assertFalse(f.service.position_size(symbol, 'buy', entry, 1.098)['approved'])
            with self.assertRaises(OrderRejectedError):
                LiveEntry(mt,f.service,f.pin,f.authorize).open(**(f.params | dict(symbol=symbol)))
        self.assertEqual([p.symbol for p in mt.positions], list(PORTFOLIO_SYMBOLS))
        self.assertEqual(len(mt.sent), 4)

    def test_new_position_during_authorization_cancels_send(self):
        f = self.fixture(entries.LiveEntryTests)
        mt = f.fake
        symbol = 'EURUSDc'
        mt.symbols[symbol] = NS(**(vars(mt.symbols['EURUSD']) | dict(name=symbol, filling_mode=1)))
        mt.ticks[symbol] = mt.ticks['EURUSD']
        seed_rates(mt, symbol)
        def changed():
            mt.positions.append(NS(symbol=symbol))
            return True
        f.authorize.side_effect = changed
        with self.assertRaises(OrderRejectedError):
            f.entry.open(**(f.params | dict(symbol=symbol)))
        f.authorize.assert_called_once()
        self.assertEqual(mt.sent, [])

    def test_target_close_keeps_peer(self):
        f = self.fixture(managers.LiveManagementTests)
        f.set_tick(1.099)
        p = f.add_fill(profit=-25.)
        p.symbol = 'EURUSDc'
        f.fake.deals[p.identifier][0].symbol = p.symbol
        peer = NS(**(vars(p) | dict(symbol='GBPUSDc', ticket=778, identifier=67891)))
        f.fake.positions.insert(0,peer)
        before = vars(peer).copy()
        with patch.object(f.service,'market_snapshot',return_value={'analysis_allowed':True,'timeframes':{'M15':{'quality':{'last_closed_close_utc':f.m15}}}}):
            f.fake.symbols[p.symbol] = f.fake.symbols['EURUSD']
            f.fake.ticks[p.symbol] = f.fake.ticks['EURUSD']
            f.manage(symbol=p.symbol,action='CLOSE', level=None)
        self.assertEqual(f.fake.positions,[peer])
        self.assertEqual(vars(peer),before)
        self.assertEqual(f.fake.sent[-1]['position'],777)
