"""Order execution for MetaTrader 5, deliberately separate from readonly_guard.

ReadOnlyMt5 never exposes order functions, so this module must wrap the raw MetaTrader5
module itself. The boundary is explicit: TradingMt5 has a whitelist of the read functions
it needs plus order_send, and nothing else. PlaceOrderConfig gates execution: it is armed
only when MT5_TRADING_ENABLED=1, and refuses orders when any safety rule fails.

Safety rules (fail closed, all enforced here, never delegated to the caller):
- the feature flag MT5_TRADING_ENABLED must be exactly "1";
- a stop-loss price is mandatory on every order;
- volume must be positive and within the broker's volume range;
- the entry is a market order at Bid (sell) or Ask (buy); a deviation in points is allowed;
- every order carries the desk's magic number so its positions are identifiable.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger("mt5-trading")

# The desk's orders carry this magic so they can be told apart from manual ones.
DESK_MAGIC = 26051

# Read functions the executor needs, plus the one write function. Everything else raises.
TRADING_FUNCTIONS = frozenset({
    "symbol_info", "symbol_info_tick", "account_info", "positions_get", "order_send",
    "last_error",
})

FALLBACK_FILLING = ("IOC", "FOK", "RETURN")


class TradingDisabledError(PermissionError):
    """Raised when an order is attempted while MT5_TRADING_ENABLED is not exactly "1"."""


class OrderRejectedError(RuntimeError):
    """Raised when MT5 rejects an order or the pre-order checks fail."""


@dataclass(frozen=True)
class TradingGate:
    enabled: bool

    @classmethod
    def from_env(cls) -> "TradingGate":
        return cls(enabled=os.environ.get("MT5_TRADING_ENABLED", "").strip() == "1")


class TradingMt5:
    """A narrow wrapper over the raw MetaTrader5 module: reads plus order_send, nothing else."""

    __slots__ = ("_module",)

    def __init__(self, module: Any):
        object.__setattr__(self, "_module", module)

    def __getattr__(self, name: str) -> Any:
        if name.isupper():
            return getattr(self._module, name)
        if name in TRADING_FUNCTIONS:
            return getattr(self._module, name)
        raise AttributeError(f"MT5 function '{name}' is not available to the order executor")


class OrderExecutor:
    """Places the desk's confirmed orders. Every rule fails closed."""

    def __init__(self, module: Any, gate: TradingGate, clock: Any = None):
        self.mt5 = TradingMt5(module)
        self.gate = gate

    def place_order(
        self,
        *,
        symbol: str,
        side: str,
        volume: float,
        stop_loss: float,
        take_profit: float | None = None,
        deviation_points: int = 30,
    ) -> dict[str, Any]:
        if not self.gate.enabled:
            raise TradingDisabledError(
                "Order placement is disabled: set MT5_TRADING_ENABLED=1 to arm it"
            )
        if side not in {"buy", "sell"}:
            raise OrderRejectedError(f"side must be buy or sell, got {side!r}")
        if not isinstance(volume, (int, float)) or not volume > 0:
            raise OrderRejectedError("volume must be a positive number")
        if not isinstance(stop_loss, (int, float)) or not stop_loss > 0:
            raise OrderRejectedError("a stop-loss price is mandatory")

        mt5 = self.mt5
        account = mt5.account_info()
        if account is None:
            raise OrderRejectedError(f"cannot read the MT5 account: {mt5.last_error()}")
        info = mt5.symbol_info(symbol)
        if info is None:
            raise OrderRejectedError(f"symbol {symbol} does not exist: {mt5.last_error()}")
        if not info.visible and not mt5.symbol_select(symbol, True):
            raise OrderRejectedError(f"cannot add {symbol} to Market Watch: {mt5.last_error()}")

        # Volume within the broker's own bounds, floored to its step.
        step = float(info.volume_step) or 0.01
        vmin, vmax = float(info.volume_min), float(info.volume_max)
        stepped = max(vmin, (float(volume) // step) * step)
        if stepped > vmax:
            raise OrderRejectedError(
                f"volume {volume} exceeds the broker maximum {vmax} for {symbol}"
            )
        if stepped != volume:
            logger.info("volume %s adjusted to the broker step: %s", volume, stepped)

        tick = mt5.symbol_info_tick(symbol)
        if tick is None:
            raise OrderRejectedError(f"no tick for {symbol}: {mt5.last_error()}")
        price = float(tick.ask if side == "buy" else tick.bid)
        order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL

        for filling in FALLBACK_FILLING:
            request = {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": symbol,
                "volume": stepped,
                "type": order_type,
                "price": price,
                "sl": float(stop_loss),
                "tp": float(take_profit) if take_profit else 0.0,
                "deviation": max(0, int(deviation_points)),
                "magic": DESK_MAGIC,
                "comment": "forex-desk",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": getattr(mt5, f"ORDER_FILLING_{filling}"),
            }
            result = mt5.order_send(request)
            if result is None:
                raise OrderRejectedError(f"order_send returned None: {mt5.last_error()}")
            retcode = int(result.retcode)
            # TRADE_RETCODE_INVALID_FILL means this filling mode is not the broker's; try the next.
            if retcode == mt5.TRADE_RETCODE_INVALID_FILL:
                logger.info("filling %s rejected for %s; trying the next mode", filling, symbol)
                continue
            break
        else:
            raise OrderRejectedError("no filling mode accepted by the broker")

        if retcode != mt5.TRADE_RETCODE_DONE:
            raise OrderRejectedError(
                f"order rejected by MT5: retcode {retcode} ({_retcode_name(mt5, retcode)})"
            )
        logger.info(
            "order done: %s %s %.2f @ %s sl %s tp %s deal %s",
            side, symbol, stepped, price, stop_loss, take_profit, result.deal,
        )
        return {
            "placed": True,
            "symbol": symbol,
            "side": side,
            "volume": stepped,
            "price": price,
            "stop_loss": float(stop_loss),
            "take_profit": float(take_profit) if take_profit else None,
            "retcode": retcode,
            "deal_ticket": int(result.deal) if result.deal else None,
            "order_ticket": int(result.order) if result.order else None,
            "comment": result.comment if result.comment else "",
        }


def _retcode_name(mt5: Any, retcode: int) -> str:
    for name in dir(mt5):
        if name.startswith("TRADE_RETCODE_") and getattr(mt5, name) == retcode:
            return name.removeprefix("TRADE_RETCODE_")
    return "UNKNOWN"
