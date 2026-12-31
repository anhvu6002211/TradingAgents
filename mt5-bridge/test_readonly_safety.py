"""L - READ-ONLY safety. Proves no trading path exists in the bridge or the TypeScript adapter."""
import ast
import asyncio
import pathlib
import re
import unittest

from fake_mt5 import NOW_UTC, FakeMt5
from readonly_guard import FORBIDDEN_FUNCTIONS, ReadOnlyMt5, ReadOnlyViolation

BRIDGE = pathlib.Path(__file__).resolve().parent
REPO = BRIDGE.parent
TRADING_NAMES = {"order_send", "order_check", "order_modify", "order_close", "order_delete",
                 "position_close", "position_modify", "positions_close", "login"}
EXPECTED_TOOLS = {
    "mt5_health_check", "mt5_get_account_snapshot", "mt5_get_symbol_specs", "mt5_get_tick",
    "mt5_get_closed_candles", "mt5_get_market_snapshot", "mt5_get_market_context", "mt5_poll_state", "mt5_get_open_positions",
    "mt5_calculate_profit", "mt5_calculate_position_size",
}


class ReadOnlySafetyTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeMt5(NOW_UTC)
        self.mt5 = ReadOnlyMt5(self.fake)

    def test_trading_functions_are_blocked(self):
        for name in ("order_send", "order_check", "login"):
            with self.subTest(name=name), self.assertRaises(ReadOnlyViolation):
                getattr(self.mt5, name)
        self.assertEqual(self.fake.forbidden_calls, [])

    def test_unknown_functions_are_blocked_by_default(self):
        with self.assertRaises(ReadOnlyViolation):
            self.mt5.anything_new_in_a_future_package()

    def test_read_functions_and_constants_pass_through(self):
        self.assertIsNotNone(self.mt5.account_info())
        self.assertEqual(self.mt5.ORDER_TYPE_BUY, 0)

    def test_initialize_refuses_credentials(self):
        for field in ("login", "password", "server"):
            with self.subTest(field=field), self.assertRaises(ReadOnlyViolation):
                self.mt5.initialize(**{field: None})
        with self.assertRaises(ReadOnlyViolation):
            self.mt5.initialize("path", 12345)
        self.assertTrue(self.mt5.initialize(timeout=1000))

    def test_facade_cannot_be_patched(self):
        with self.assertRaises(ReadOnlyViolation):
            self.mt5.order_send = lambda *_: None

    def test_no_trading_calls_in_bridge_source(self):
        # Enumerate each one-shot worker and exact call counts. Legacy executor and MCP stay locked.
        skip = {"readonly_guard.py", "fake_mt5.py"}
        for path in BRIDGE.glob("*.py"):
            if path.name in skip or path.name.startswith("test_"):
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"))
            allowed = set()
            if path.name == 'order_exec.py':
                # Post-fill polling may read pending orders once per iteration, never check or send.
                for owner, names, count in [('LiveEntry', ('open', '_ready'), 2),
                                            ('LiveEntry', ('_confirm_fill',), 1),
                                            ('LiveManagement', ('manage',), 1),
                                            ('LiveLimit', ('inspect', '_prepare', 'execute'), 3)]:
                    methods = [m for cls in tree.body if isinstance(cls, ast.ClassDef) and cls.name == owner
                               for m in cls.body if isinstance(m, ast.FunctionDef) and m.name in names]
                    calls = {n.func for m in methods for n in ast.walk(m) if isinstance(n, ast.Call)
                             and isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name)
                             and n.func.value.id == 'mt' and n.func.attr in ('orders_get', 'order_check', 'order_send')}
                    writes = [] if names == ('_confirm_fill',) else ['order_check', 'order_send']
                    self.assertCountEqual([n.attr for n in calls], ['orders_get'] * count + writes)
                    allowed.update(calls)
            for node in ast.walk(tree):
                if node in allowed:
                    continue
                name = (node.attr if isinstance(node, ast.Attribute)
                        else node.id if isinstance(node, ast.Name) else None)
                with self.subTest(file=path.name, name=name):
                    self.assertNotIn(name, TRADING_NAMES | FORBIDDEN_FUNCTIONS)
                if isinstance(node, (ast.Import, ast.ImportFrom)):
                    for alias in node.names:
                        self.assertNotIn(alias.name, TRADING_NAMES)

    def test_order_send_lives_only_in_order_exec(self):
        for path in BRIDGE.glob("*.py"):
            if path.name in {"order_exec.py", "fake_mt5.py", "readonly_guard.py"} or path.name.startswith("test_"):
                continue
            self.assertNotIn("order_send", path.read_text(encoding="utf-8"), path.name)

    def test_no_direct_metatrader5_use_outside_connection(self):
        for path in BRIDGE.glob("*.py"):
            if path.name in {"mt5_connection.py"} or path.name.startswith("test_"):
                continue
            self.assertNotIn("import MetaTrader5", path.read_text(encoding="utf-8"), path.name)

    def test_no_trading_calls_in_typescript_adapter(self):
        pattern = re.compile(r"\b(order_send|order_check|order_modify|order_close|position_close)\b")
        for path in (REPO / "src" / "forex").glob("*.ts"):
            text = path.read_text(encoding="utf-8")
            for line in text.splitlines():
                if pattern.search(line):
                    # Only allowed inside the explicit deny-list of the MCP client.
                    self.assertIn("FORBIDDEN", line, f"{path.name}: {line.strip()}")

    def test_mcp_server_exposes_only_read_tools(self):
        import server  # noqa: PLC0415 - imports FastMCP; does not touch MT5 until a tool runs
        tools = asyncio.run(server.mcp.list_tools())
        self.assertEqual({t.name for t in tools}, EXPECTED_TOOLS)


if __name__ == "__main__":
    unittest.main()
