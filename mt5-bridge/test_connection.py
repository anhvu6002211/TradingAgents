"""A (connection) and K (reconnection) - unit tests against a simulated terminal."""
import os
import unittest
from unittest import mock

from fake_mt5 import NOW_UTC, SERVER_OFFSET, FakeMt5
from mt5_connection import Mt5Connection, Mt5ConnectionError


def connection(fake, **kw):
    return Mt5Connection(loader=lambda: fake, terminal_path="", clock=lambda: NOW_UTC,
                         sleep=lambda _s: None, max_attempts=kw.pop("max_attempts", 3), **kw)


@mock.patch.dict(os.environ, {}, clear=False)
class ConnectionTests(unittest.TestCase):
    def setUp(self):
        os.environ.pop("MT5_SERVER_UTC_OFFSET_HOURS", None)
        self.fake = FakeMt5(NOW_UTC)

    def test_connects_without_credentials_and_with_timeout(self):
        conn = connection(self.fake, timeout_ms=5000)
        conn.ensure()
        args, kwargs = self.fake.init_calls[0]
        self.assertEqual(args, ())
        self.assertEqual(kwargs, {"timeout": 5000})
        self.assertNotIn("login", kwargs)
        self.assertNotIn("password", kwargs)

    def test_health_reports_real_broker_and_currency(self):
        h = connection(self.fake).health()
        self.assertTrue(h["connected"])
        self.assertEqual(h["account"]["broker"], "Test Broker Ltd")
        self.assertEqual(h["account"]["server"], "TestBroker-Demo")
        self.assertEqual(h["account"]["currency"], "USD")
        self.assertEqual(h["account"]["account_type"], "demo")
        self.assertEqual(h["bridge_mode"], "read-only")
        self.assertNotIn("login", str(h["account"]))

    def test_authorization_failure_is_reported_not_faked(self):
        self.fake.init_ok = False
        self.fake.init_error = (-6, "Terminal: Authorization failed")
        conn = connection(self.fake, max_attempts=2)
        with self.assertRaises(Mt5ConnectionError) as ctx:
            conn.ensure()
        self.assertIn("-6", str(ctx.exception))
        self.assertIn("Login to Trade Account", str(ctx.exception))
        self.assertEqual(len(self.fake.init_calls), 2)
        h = conn.health()
        self.assertFalse(h["connected"])
        self.assertIn("Authorization failed", h["error"])

    def test_terminal_not_connected_to_broker_is_unhealthy(self):
        self.fake.terminal_connected = False
        with self.assertRaises(Mt5ConnectionError) as ctx:
            connection(self.fake, max_attempts=1).ensure()
        self.assertIn("not connected to the broker", str(ctx.exception))

    def test_reconnects_after_terminal_link_is_lost(self):
        conn = connection(self.fake)
        conn.ensure()
        self.fake.terminal_alive = False  # terminal restarted / IPC lost
        with self.assertRaises(Mt5ConnectionError):
            conn.ensure()
        self.assertEqual(conn.reconnects, 1)
        self.fake.terminal_alive = True
        conn.ensure()
        self.assertGreaterEqual(len(self.fake.init_calls), 2)
        self.assertGreaterEqual(self.fake.shutdown_calls, 1)

    def test_shutdown_is_safe_and_idempotent(self):
        conn = connection(self.fake)
        conn.shutdown()
        self.assertEqual(self.fake.shutdown_calls, 0)
        conn.ensure()
        conn.shutdown()
        conn.shutdown()
        self.assertEqual(self.fake.shutdown_calls, 1)

    def test_server_offset_inferred_from_fresh_tick(self):
        offset, source = connection(self.fake).server_utc_offset(["EURUSD"])
        self.assertEqual(offset, SERVER_OFFSET)
        self.assertEqual(source, "inferred-from-live-tick")

    def test_server_offset_unknown_when_market_closed(self):
        self.fake.ticks["EURUSD"] = self.fake.make_tick(1.1, 12, age_s=1800)
        offset, reason = connection(self.fake).server_utc_offset(["EURUSD"])
        self.assertIsNone(offset)
        self.assertIn("not fresh", reason)

    def test_server_offset_operator_setting_wins(self):
        with mock.patch.dict(os.environ, {"MT5_SERVER_UTC_OFFSET_HOURS": "3"}):
            self.assertEqual(connection(self.fake).server_utc_offset(["EURUSD"]), (10800, "configured"))

    def test_preload_imports_once_without_initialize(self):
        calls = []

        def loader():
            calls.append(1)
            return self.fake

        conn = Mt5Connection(loader=loader, terminal_path="", clock=lambda: NOW_UTC, sleep=lambda _s: None)
        conn.preload()
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.fake.init_calls, [])

    def test_preload_swallows_loader_error(self):
        def loader():
            raise Mt5ConnectionError("MetaTrader5 Python package is not installed.")

        conn = Mt5Connection(loader=loader, terminal_path="", clock=lambda: NOW_UTC, sleep=lambda _s: None)
        conn.preload()  # must not raise


if __name__ == "__main__":
    unittest.main()
