"""Read-only facade over the MetaTrader5 Python module.

Every MT5 call in this bridge goes through ReadOnlyMt5. It exposes an explicit allowlist of
read and hypothetical-calculation functions plus the module's UPPER_CASE constants. Anything
else (order_send, order_check, login, ...) raises ReadOnlyViolation, so even a coding mistake
cannot reach a trading function through this object.
"""
from __future__ import annotations

import os
from typing import Any

# Functions that read terminal/account/market state or compute hypothetical values.
ALLOWED_FUNCTIONS = frozenset({
    "initialize", "shutdown", "last_error", "version",
    "terminal_info", "account_info",
    "symbols_total", "symbol_info", "symbol_info_tick", "symbol_select",
    "copy_rates_from_pos", "copy_rates_range", "copy_ticks_from", "copy_ticks_range",
    "positions_total", "positions_get", "history_deals_get",
    "order_calc_profit", "order_calc_margin",
})

# Named explicitly so tests and reviewers can see the boundary. order_check is a dry run but is
# part of the order pipeline, and login would let code switch accounts with stored credentials.
FORBIDDEN_FUNCTIONS = frozenset({
    "order_send", "order_check", "login", "orders_get", "orders_total",
    "market_book_add", "market_book_get", "market_book_release",
})

# initialize() must attach to the terminal the user already signed in to by hand.
FORBIDDEN_INITIALIZE_ARGS = frozenset({"login", "password", "server"})


class ReadOnlyViolation(PermissionError):
    """Raised when code tries to reach an MT5 function outside the read-only allowlist."""


class ReadOnlyMt5:
    __slots__ = ("_module",)

    def __init__(self, module: Any):
        object.__setattr__(self, "_module", module)

    def __getattr__(self, name: str) -> Any:
        if name.isupper():
            return getattr(self._module, name)
        if name in ALLOWED_FUNCTIONS and name not in FORBIDDEN_FUNCTIONS:
            if name == "initialize":
                return self._initialize
            return getattr(self._module, name)
        raise ReadOnlyViolation(f"MT5 function '{name}' is not available in read-only mode")

    def __setattr__(self, name: str, value: Any) -> None:
        raise ReadOnlyViolation("ReadOnlyMt5 cannot be modified")

    def _initialize(self, *args: Any, **kwargs: Any) -> Any:
        blocked = FORBIDDEN_INITIALIZE_ARGS.intersection(kwargs)
        # Explicit auto-login is allowed only when trading is enabled (MT5_TRADING_ENABLED=1):
        # a read-only deployment must always attach to the manually signed-in terminal, but
        # a trading deployment may sign in to the account pinned via MT5_LOGIN/MT5_PASSWORD/
        # MT5_SERVER, which mt5_connection verifies against account_info() afterwards.
        if (blocked or len(args) > 1) and os.environ.get("MT5_TRADING_ENABLED", "").strip() != "1":
            raise ReadOnlyViolation(
                "initialize() must not receive login, password or server; "
                "sign in manually in the MetaTrader 5 terminal instead"
            )
        return self._module.initialize(*args, **kwargs)
