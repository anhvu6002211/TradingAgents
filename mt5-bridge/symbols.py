"""Symbol allowlist and broker contract specifications read live from MT5.

No broker values are assumed. A symbol whose critical specs are missing or invalid is marked
not eligible for trade analysis; callers must then return HOLD.
"""
from __future__ import annotations

import os
import re
from typing import Any

DEFAULT_SYMBOLS = ("EURUSD", "GBPUSD", "XAUUSD", "BTCUSD")
LEGACY_DESK_SYMBOLS = ('EURUSDc', 'GBPUSDc', 'XAUUSDc', 'BTCUSDc')
LIVE_DESK_SYMBOLS = (*LEGACY_DESK_SYMBOLS, 'ETHUSDc')
# A scanner write worker is pinned to ONE of these, never the whole read roster.
SCANNER_DESK_SYMBOLS = tuple(('AUDCADc,AUDCHFc,AUDJPYc,AUDNZDc,AUDUSDc,BTCUSDc,CADJPYc,CHFJPYc,ETHUSDc,'
                              'EURAUDc,EURCADc,EURCHFc,EURGBPc,EURJPYc,EURNZDc,EURUSDc,GBPAUDc,GBPCADc,'
                              'GBPCHFc,GBPJPYc,GBPNZDc,GBPUSDc,NZDJPYc,NZDUSDc,USDCADc,USDCHFc,USDJPYc,'
                              'XAGUSDc,XAUUSDc').split(','))
SYMBOL_PATTERN = re.compile(r"^[A-Za-z0-9._#\-]{3,32}$")

# Broker variants (XAUUSDm, BTCUSD.r, GOLD#) share their root's asset class.
_METAL = re.compile(r"^(XAU|XAG|GOLD|SILVER)")
_CRYPTO = re.compile(r"^(BTC|XBT|BITCOIN|ETHUSD)")

TRADE_MODES = {0: "disabled", 1: "long-only", 2: "short-only", 3: "close-only", 4: "full"}

SPEC_FIELDS = (
    "name", "description", "currency_base", "currency_profit", "currency_margin",
    "digits", "point", "trade_tick_size", "trade_tick_value", "trade_tick_value_profit",
    "trade_tick_value_loss", "trade_contract_size", "volume_min", "volume_max", "volume_step",
    "trade_stops_level", "trade_freeze_level", "trade_mode", "trade_calc_mode",
    "swap_mode", "swap_long", "swap_short", "spread", "spread_float",
)

POSITIVE_REQUIRED = ("point", "trade_tick_size", "trade_tick_value", "trade_contract_size",
                     "volume_min", "volume_max", "volume_step")
TEXT_REQUIRED = ("currency_base", "currency_profit", "currency_margin")


def allowed_symbols() -> tuple[str, ...]:
    """Operator allowlist (MT5_ALLOWED_SYMBOLS, comma-separated)."""
    raw = os.environ.get("MT5_ALLOWED_SYMBOLS", "")
    return tuple(s.strip() for s in raw.split(",") if s.strip()) or DEFAULT_SYMBOLS


def asset_class(symbol: str) -> str:
    """'metal' (gold/silver), 'crypto' (bitcoin or ether/USD) or 'fx'. Decides default limits and session rules."""
    upper = symbol.upper()
    if _METAL.match(upper):
        return "metal"
    if _CRYPTO.match(upper):
        return "crypto"
    return "fx"


def env_suffix(symbol: str) -> str:
    """Symbol as an environment-variable suffix: BTCUSD.r -> BTCUSD_R."""
    return re.sub(r"[^A-Z0-9]", "_", symbol.upper())


def validate_symbol_name(symbol: str) -> str:
    if not isinstance(symbol, str) or not SYMBOL_PATTERN.match(symbol):
        raise ValueError("Invalid symbol name")
    return symbol


def require_allowed(symbol: str) -> str:
    validate_symbol_name(symbol)
    allowed = allowed_symbols()
    if symbol not in allowed:
        raise ValueError(
            f"Symbol {symbol} is not enabled for analysis. Enabled: {', '.join(allowed)} "
            "(set MT5_ALLOWED_SYMBOLS to change the list)."
        )
    return symbol


def _plain(value: Any) -> Any:
    return value.item() if hasattr(value, "item") else value


def describe_specs(info: Any) -> dict[str, Any]:
    """Return the broker's specs and an eligibility verdict with reasons."""
    specs = {field: _plain(getattr(info, field, None)) for field in SPEC_FIELDS}
    problems: list[str] = []
    for field in POSITIVE_REQUIRED:
        value = specs.get(field)
        if not isinstance(value, (int, float)) or value <= 0:
            problems.append(f"{field} missing or not positive")
    for field in TEXT_REQUIRED:
        if not specs.get(field):
            problems.append(f"{field} missing")
    digits = specs.get("digits")
    if not isinstance(digits, int) or digits < 0:
        problems.append("digits missing")
    vmin, vmax = specs.get("volume_min"), specs.get("volume_max")
    if isinstance(vmin, (int, float)) and isinstance(vmax, (int, float)) and vmax < vmin:
        problems.append("volume_max < volume_min")
    for field in ("trade_stops_level", "trade_freeze_level"):
        if not isinstance(specs.get(field), int) or specs[field] < 0:
            problems.append(f"{field} missing")
    mode = specs.get("trade_mode")
    specs["trade_mode_name"] = TRADE_MODES.get(mode, "unknown")
    if mode != 4:
        problems.append(f"trade mode is {specs['trade_mode_name']}, not full trading")
    specs["eligible_for_trade_analysis"] = not problems
    specs["eligibility_problems"] = problems
    return specs
