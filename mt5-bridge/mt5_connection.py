"""Connection lifecycle for the MT5 terminal that the user signed in to manually.

- initialize() attaches to the running terminal; it never passes login, password or server.
- ensure() health-checks the IPC link and the broker account and reconnects when the link is lost.
- Diagnostics go to stderr via logging: stdout carries MCP JSON-RPC and must stay clean.
- MT5 bar and tick timestamps are expressed in the broker's server time. server_utc_offset()
  resolves the offset (operator setting first, otherwise inferred from fresh ticks) so callers
  can convert to real UTC and detect stale data honestly.
"""
from __future__ import annotations

import atexit
import logging
import os
import time
from collections.abc import Callable, Iterable
from datetime import datetime, timezone
from typing import Any

from readonly_guard import ReadOnlyMt5

log = logging.getLogger("mt5-bridge")

ACCOUNT_TRADE_MODES = {0: "demo", 1: "contest", 2: "real"}


class Mt5ConnectionError(RuntimeError):
    """MT5 is not usable. The message is the real terminal error, never a fabricated success."""


def _default_loader() -> Any:
    try:
        import MetaTrader5 as mt5  # noqa: N813 - the package's own name
    except ImportError as exc:
        raise Mt5ConnectionError(
            "MetaTrader5 Python package is not installed. Run: pip install -r mt5-bridge/requirements.txt"
        ) from exc
    return mt5


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return float(raw)
    except ValueError as exc:
        raise Mt5ConnectionError(f"Environment variable {name} must be a number") from exc


class Mt5Connection:
    def __init__(
        self,
        *,
        loader: Callable[[], Any] = _default_loader,
        terminal_path: str | None = None,
        timeout_ms: int | None = None,
        max_attempts: int | None = None,
        retry_delay_s: float = 1.0,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._loader = loader
        self._terminal_path = terminal_path if terminal_path is not None else os.environ.get("MT5_TERMINAL_PATH")
        self._timeout_ms = int(timeout_ms if timeout_ms is not None else _env_float("MT5_INIT_TIMEOUT_MS", 10_000))
        self._max_attempts = int(max_attempts if max_attempts is not None else _env_float("MT5_RECONNECT_ATTEMPTS", 3))
        self._retry_delay_s = retry_delay_s
        self._clock = clock
        self._sleep = sleep
        self._mt5: ReadOnlyMt5 | None = None
        self._initialized = False
        self.reconnects = 0
        self.last_ok_at: float | None = None
        self.last_error: str | None = None
        self._offset: tuple[int, str, float] | None = None  # (seconds, source, resolved_at)

    # ---- lifecycle -------------------------------------------------------------------------

    def _module(self) -> ReadOnlyMt5:
        if self._mt5 is None:
            self._mt5 = ReadOnlyMt5(self._loader())
        return self._mt5

    @property
    def raw_module(self):
        """The raw MetaTrader5 module, for the order executor only (TradingMt5 wraps it).

        Deliberately not used by the read-only service: everything there stays on ReadOnlyMt5.
        """
        return self._loader()

    def preload(self) -> None:
        """Import MetaTrader5 now, without connecting to the terminal.

        Call before the MCP stdio server starts: on Windows, importing MetaTrader5 while another
        thread is blocked reading stdin stalls until the next client message arrives.
        """
        try:
            self._module()
        except Mt5ConnectionError as exc:
            log.warning("%s", exc)

    def _initialize_once(self) -> None:
        mt5 = self._module()
        # Optional auto-login: when MT5_LOGIN / MT5_PASSWORD / MT5_SERVER are set in the
        # environment (never written to any file), initialize() signs in to that account
        # itself instead of relying on the account the terminal was manually signed in to.
        account_id = os.environ.get("MT5_LOGIN", "").strip()
        secret = os.environ.get("MT5_PASSWORD", "")
        broker_server = os.environ.get("MT5_SERVER", "").strip()
        kwargs = {"timeout": self._timeout_ms}
        if account_id and secret and broker_server:
            try:
                kwargs["login"] = int(account_id)
            except ValueError as exc:
                raise Mt5ConnectionError(f"MT5_LOGIN must be an account number, got {account_id!r}") from exc
            kwargs["password"] = secret
            kwargs["server"] = broker_server
        ok = mt5.initialize(self._terminal_path, **kwargs) if self._terminal_path else mt5.initialize(**kwargs)
        if not ok:
            code = mt5.last_error()
            mt5.shutdown()
            raise Mt5ConnectionError(_explain_initialize_error(code))
        self._initialized = True
        self._offset = None
        if account_id and secret and broker_server:
            log.info("MT5 initialized with explicit sign-in to account %s on %s", account_id, broker_server)

    def _healthy(self) -> tuple[bool, str]:
        mt5 = self._module()
        terminal = mt5.terminal_info()
        if terminal is None:
            return False, f"terminal_info unavailable: {mt5.last_error()}"
        if not getattr(terminal, "connected", False):
            return False, "MT5 terminal is running but not connected to the broker trade server"
        if mt5.account_info() is None:
            return False, f"No signed-in MT5 account: {mt5.last_error()}"
        # When the operator pins an account, refuse to run against any other one.
        expected = os.environ.get("MT5_LOGIN", "").strip()
        if expected and str(getattr(mt5.account_info(), "login", "")) != expected:
            return False, (
                f"wrong MT5 account signed in: terminal has {getattr(mt5.account_info(), 'login', '?')}, "
                f"MT5_LOGIN expects {expected}"
            )
        return True, "ok"

    def ensure(self) -> ReadOnlyMt5:
        """Return a healthy read-only MT5 handle, reconnecting if needed. Raises Mt5ConnectionError."""
        problem = "not initialized"
        if self._initialized:
            ok, problem = self._healthy()
            if ok:
                self.last_ok_at = self._clock()
                return self._module()
            log.warning("MT5 health check failed (%s); reconnecting", problem)
            self.shutdown()
            self.reconnects += 1
        for attempt in range(1, self._max_attempts + 1):
            try:
                self._initialize_once()
                ok, problem = self._healthy()
                if ok:
                    self.last_ok_at = self._clock()
                    self.last_error = None
                    log.info("MT5 connected (attempt %d)", attempt)
                    return self._module()
                self.shutdown()
            except Mt5ConnectionError as exc:
                problem = str(exc)
            log.warning("MT5 connect attempt %d/%d failed: %s", attempt, self._max_attempts, problem)
            if attempt < self._max_attempts:
                self._sleep(self._retry_delay_s * attempt)
        self.last_error = problem
        raise Mt5ConnectionError(problem)

    def shutdown(self) -> None:
        if self._initialized and self._mt5 is not None:
            try:
                self._mt5.shutdown()
            except Exception:  # noqa: BLE001 - shutdown must never raise during cleanup
                log.exception("MT5 shutdown raised")
        self._initialized = False
        self._offset = None

    def register_atexit(self) -> None:
        atexit.register(self.shutdown)

    # ---- diagnostics -----------------------------------------------------------------------

    def health(self) -> dict[str, Any]:
        """Real connection status. Never raises; failures are reported, not hidden."""
        now = self._clock()
        try:
            mt5 = self.ensure()
        except Mt5ConnectionError as exc:
            return {"connected": False, "error": str(exc), "reconnects": self.reconnects,
                    "checked_at_utc": _iso(now), "source": "MetaTrader 5 terminal (local IPC)"}
        terminal = mt5.terminal_info()
        account = mt5.account_info()
        version = mt5.version()
        return {
            "connected": True,
            "checked_at_utc": _iso(now),
            "source": "MetaTrader 5 terminal (local IPC)",
            "terminal": {
                "company": getattr(terminal, "company", None),
                "name": getattr(terminal, "name", None),
                "build": getattr(terminal, "build", None),
                "connected_to_trade_server": bool(getattr(terminal, "connected", False)),
                "ping_last_ms": _ping_ms(getattr(terminal, "ping_last", None)),
                "algo_trading_enabled_in_terminal": bool(getattr(terminal, "trade_allowed", False)),
            },
            "account": {
                "broker": getattr(account, "company", None),
                "server": getattr(account, "server", None),
                "currency": getattr(account, "currency", None),
                "account_type": ACCOUNT_TRADE_MODES.get(getattr(account, "trade_mode", None), "unknown"),
            },
            "python_package_version": list(version) if version else None,
            "reconnects": self.reconnects,
            "bridge_mode": "read-only",
        }

    # ---- server time -----------------------------------------------------------------------

    def server_utc_offset(self, probe_symbols: Iterable[str]) -> tuple[int | None, str]:
        """Seconds to subtract from MT5 timestamps to obtain UTC.

        Order: MT5_SERVER_UTC_OFFSET_HOURS (operator) -> cached inference (< 6 h) -> inference from
        the freshest tick among probe_symbols, accepted only when it lands within 2 minutes of a
        whole hour. Returns (None, reason) when the offset cannot be established (e.g. market closed).
        """
        configured = os.environ.get("MT5_SERVER_UTC_OFFSET_HOURS")
        if configured is not None and configured.strip():
            try:
                hours = float(configured)
            except ValueError:
                return None, "MT5_SERVER_UTC_OFFSET_HOURS is not a number"
            return int(round(hours * 3600)), "configured"
        now = self._clock()
        if self._offset and now - self._offset[2] < 6 * 3600:
            return self._offset[0], self._offset[1]
        mt5 = self.ensure()
        newest = None
        for symbol in probe_symbols:
            tick = mt5.symbol_info_tick(symbol)
            if tick is not None and getattr(tick, "time", 0):
                newest = max(newest or 0, int(tick.time))
        if newest is None:
            return None, "no tick available to infer broker server time offset"
        raw = newest - now
        offset = int(round(raw / 3600.0)) * 3600
        if abs(raw - offset) > 120 or abs(offset) > 14 * 3600:
            return None, "latest tick is not fresh; cannot infer server time offset (market may be closed)"
        self._offset = (offset, "inferred-from-live-tick", now)
        return offset, "inferred-from-live-tick"


def _ping_ms(value: Any) -> float | None:
    # terminal_info().ping_last is reported in microseconds.
    return None if value in (None, 0) else round(float(value) / 1000.0, 1)


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


def _explain_initialize_error(code: Any) -> str:
    number = code[0] if isinstance(code, tuple) and code else None
    hints = {
        -6: "the terminal could not authorize the account. Open MetaTrader 5, use File > Login to Trade "
            "Account, sign in manually, and wait until the status bar shows a live connection.",
        -10005: "IPC timeout. Make sure MetaTrader 5 is open and not blocked by a dialog, then retry.",
        -10003: "IPC initialization failed. Start MetaTrader 5 (same Windows user, same 64-bit build) and retry.",
    }
    hint = hints.get(number, "check that MetaTrader 5 is running and signed in.")
    return f"MT5 initialize failed {code}: {hint}"
