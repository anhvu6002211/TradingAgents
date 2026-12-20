"""Paper only: fake terminal, synthetic bars and an isolated event directory."""
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from fake_mt5 import FakeMt5, NOW_UTC
from paper_runner import PaperScanner, SYMBOLS, configure_paper, exclusive
from test_service import build, seed_rates
from test_setups import history


class PaperTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.enterContext(redirect_stdout(io.StringIO()))
        configure_paper()
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.events = self.root / 'events.jsonl'
        self.fake = FakeMt5(NOW_UTC)
        self.fake.account.currency = 'USC'
        for name in SYMBOLS:
            self.fake.symbols[name] = deepcopy(self.fake.symbols[name[:-1]])
            self.fake.symbols[name].name = name
            self.fake.ticks[name] = self.fake.ticks[name[:-1]]
            seed_rates(self.fake, name)
        self.svc = build(self.fake)
        self.scanner = PaperScanner(self.svc, self.events)
        self.symbol = SYMBOLS[0]
        self.seed()

    def seed(self, short=False):
        rows = self.fake.rates[(self.symbol, self.fake.TIMEFRAME_M15)]
        for row, bar in zip(rows[-65:-1], history('LIQUIDITY_SWEEP'), strict=True):
            def price(value):
                return round(1.1 + (value - 100) * (-1 if short else 1) * 0.0001, 5)
            row.update(open=price(bar.open), close=price(bar.close),
                       high=price(bar.low if short else bar.high), low=price(bar.high if short else bar.low))

    def scan(self, price, age=1, spread=12):
        self.fake.ticks[self.symbol] = self.fake.make_tick(price, spread, age_s=age)
        self.scanner.scan_once()

    def records(self):
        return [json.loads(line) for line in self.events.read_text(encoding='utf-8').splitlines()]

    def test_paper_only_config_and_fees(self):
        self.assertEqual(os.environ['MT5_TRADING_ENABLED'], '0')
        for symbol in SYMBOLS:
            self.assertEqual(self.svc.fee_check(symbol, 'USC')['status'], 'OK')
            self.assertEqual(self.svc.fee_check(symbol, 'VND')['status'], 'BLOCKED')
        self.assertFalse(self.fake.forbidden_calls)

    def test_long_resume_and_no_duplicate_on_same_candle(self):
        self.scan(1.10000)
        self.assertEqual(self.scanner.status[self.symbol]['type'], 'WATCHLIST')
        self.scan(1.10025)
        p = self.scanner.position
        self.assertEqual(p['type'], 'PAPER_OPEN')
        self.assertEqual(p['entry'], 1.10037)
        self.assertAlmostEqual(p['target'] - p['entry'], 1.5 * (p['entry'] - p['stop']))
        self.scanner = PaperScanner(self.svc, self.events)
        self.assertEqual(self.scanner.position, p)
        with patch.object(self.svc, 'desk_context', side_effect=AssertionError('no analysis during exit')):
            self.scan(p['target'] + .0001, age=90)
            self.assertIsNotNone(self.scanner.position)
            self.scan(p['target'] + .0001, spread=100)
        self.assertIsNone(self.scanner.position)
        self.assertEqual(self.records()[-1]['reason'], 'TARGET_1.5R')
        self.scanner = PaperScanner(self.svc, self.events)
        self.scan(1.1)
        self.scan(1.1003)
        self.assertEqual(sum(r['type'] == 'PAPER_OPEN' for r in self.records()), 1)
        self.assertFalse(self.fake.forbidden_calls)

    def test_short_stop_uses_ask(self):
        self.seed(short=True)
        self.scan(1.1)
        self.scan(1.0997)
        p = self.scanner.position
        self.assertEqual(p['side'], 'SHORT')
        self.assertEqual(p['entry'], 1.0997)
        self.scan(p['stop'] - .00005)
        self.assertEqual(self.records()[-1]['reason'], 'STOP')
        self.assertLess(self.records()[-1]['result_r'], 0)

    def test_no_stale_crossing_or_restart_fill(self):
        self.scan(1.1)
        self.scan(1.1, age=90)
        self.scan(1.1003)
        self.assertIsNone(self.scanner.position)
        self.scan(1.1)
        self.scanner = PaperScanner(self.svc, self.events)
        self.scan(1.1003)
        self.assertIsNone(self.scanner.position)

    def test_invalidation_survives_restart(self):
        self.scan(1.0993)
        self.assertEqual(self.scanner.status[self.symbol]['type'], 'INVALIDATED')
        self.scanner = PaperScanner(self.svc, self.events)
        self.scan(1.1)
        self.scan(1.1003)
        self.assertIsNone(self.scanner.position)

    def test_risk_rejection(self):
        self.scan(1.1)
        self.fake.account.margin_free = 0
        self.scan(1.1003)
        self.assertIsNone(self.scanner.position)
        event = self.scanner.status[self.symbol]
        self.assertEqual(event['type'], 'BLOCKED')
        self.assertIn('margin', event['reason'])

    def test_lock_and_damaged_journal(self):
        with exclusive(self.root):
            with self.assertRaises(OSError), exclusive(self.root):
                self.fail('second process admitted')
        with exclusive(self.root):
            self.events.write_text('{', encoding='utf-8')
            with self.assertRaises(ValueError):
                PaperScanner(self.svc, self.events)
