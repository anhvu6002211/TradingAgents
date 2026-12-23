"""Offline tests for desk_coins.inventory(). No terminal, no trading calls."""
import unittest
from types import SimpleNamespace

from desk_coins import inventory
from readonly_guard import ReadOnlyMt5


def row(name, path='', base='', custom=False, trade_mode=4):
    return SimpleNamespace(name=name, path=path, currency_base=base, custom=custom, trade_mode=trade_mode)


def run(rows):
    module = SimpleNamespace(symbols_get=lambda: rows)
    return inventory(ReadOnlyMt5(module))


class DeskCoinsInventoryTests(unittest.TestCase):
    def test_crypto_folder_is_included(self):
        rows = [row('XRPUSDc', 'Crypto\\Majors\\XRPUSDc'), row('SOLUSDc', 'Crypto\\Majors\\SOLUSDc')]
        self.assertEqual(run(rows), ['SOLUSDc', 'XRPUSDc'])

    def test_digital_asset_group_is_included(self):
        self.assertEqual(run([row('ADAUSDc', 'Digital Asset\\ADAUSDc')]), ['ADAUSDc'])

    def test_btc_eth_fallback_by_base(self):
        rows = [row('BTCUSDc', 'Forex\\BTCUSDc', 'BTC'), row('ETHUSDc', 'Forex\\ETHUSDc', 'ETH'),
                row('XBTUSD', 'Stocks\\XBTUSD', 'XBT')]
        self.assertEqual(run(rows), ['BTCUSDc', 'ETHUSDc', 'XBTUSD'])

    def test_btc_eth_fallback_by_name(self):
        rows = [row('BTCUSDc', 'Other\\BTCUSDc'), row('ETHUSDc', 'Other\\ETHUSDc')]
        self.assertEqual(run(rows), ['BTCUSDc', 'ETHUSDc'])

    def test_forex_is_excluded(self):
        rows = [row('EURUSDc', 'Forex\\Majors\\EURUSDc', 'EUR'),
                row('GBPUSDc', 'Forex\\Majors\\GBPUSDc', 'GBP'),
                row('BTCUSDc', 'Crypto\\BTCUSDc')]
        self.assertEqual(run(rows), ['BTCUSDc'])

    def test_custom_and_disabled_are_excluded(self):
        rows = [row('BTCUSDc', 'Crypto\\BTCUSDc', custom=True),
                row('ETHUSDc', 'Crypto\\ETHUSDc', trade_mode=0),
                row('SOLUSDc', 'Crypto\\SOLUSDc')]
        self.assertEqual(run(rows), ['SOLUSDc'])

    def test_invalid_names_are_excluded(self):
        rows = [row('AB', 'Crypto\\AB'), row('A' * 33, 'Crypto\\' + 'A' * 33),
                row('BTC/USD', 'Crypto\\BTC/USD'), row('BTC USD', 'Crypto\\BTC USD'),
                row(None, 'Crypto\\None'), row(123, 'Crypto\\123'),
                SimpleNamespace(path='Crypto\\NoName'), row('SOLUSDc', 'Crypto\\SOLUSDc')]
        self.assertEqual(run(rows), ['SOLUSDc'])

    def test_dedup_and_sorted(self):
        rows = [row('ETHUSDc', 'Crypto\\ETHUSDc'), row('BTCUSDc', 'Crypto\\BTCUSDc'),
                row('ETHUSDc', 'Digital Asset\\ETHUSDc')]
        self.assertEqual(run(rows), ['BTCUSDc', 'ETHUSDc'])

    def test_none_catalog_is_rejected(self):
        with self.assertRaises(ValueError):
            run(None)

    def test_empty_catalog_returns_empty_list(self):
        self.assertEqual(run([]), [])


if __name__ == '__main__':
    unittest.main()
