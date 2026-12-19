"""In-memory stand-in for the MetaTrader5 module, for unit tests only. Not used at runtime."""
from __future__ import annotations

import math
from datetime import datetime, timezone
from types import SimpleNamespace as NS

SERVER_OFFSET = 2 * 3600  # broker server time = UTC+2, like many FX brokers
# Wednesday 2026-12-09 10:00:30 UTC: mid-week, 30 s after the 10:00 H1/M15 close.
NOW_UTC = int(datetime(2026, 12, 9, 10, 0, 30, tzinfo=timezone.utc).timestamp())


def last_open(now_utc: float, timeframe_s: int) -> int:
    """Open time of the newest fully closed bar at now_utc."""
    return int(now_utc // timeframe_s) * timeframe_s - timeframe_s


def eurusd_info(**overrides):
    base = dict(
        name="EURUSD", description="Euro vs US Dollar", visible=True, digits=5, point=0.00001,
        trade_tick_size=0.00001, trade_tick_value=1.0, trade_tick_value_profit=1.0,
        trade_tick_value_loss=1.0, trade_contract_size=100000.0, volume_min=0.01,
        volume_max=100.0, volume_step=0.01, currency_base="EUR", currency_profit="USD",
        currency_margin="EUR", trade_mode=4, trade_calc_mode=0, trade_stops_level=0,
        trade_freeze_level=0, swap_mode=1, swap_long=-7.5, swap_short=2.1, spread=12, spread_float=True,
    )
    base.update(overrides)
    return NS(**base)


class FakeMt5:
    TIMEFRAME_M15, TIMEFRAME_H1, TIMEFRAME_H4 = 15, 16385, 16388
    POSITION_TYPE_BUY, POSITION_TYPE_SELL = 0, 1
    ORDER_TYPE_BUY, ORDER_TYPE_SELL = 0, 1

    def __init__(self, now_utc: float, offset: int = SERVER_OFFSET):
        self.now_utc = now_utc
        self.offset = offset
        self.init_ok = True
        self.init_error = (1, "Success")
        self.init_calls: list[tuple] = []
        self.shutdown_calls = 0
        self.terminal_connected = True
        self.terminal_alive = True
        self.account = NS(login=123456, company="Test Broker Ltd", server="TestBroker-Demo", currency="USD",
                          trade_mode=0, balance=10_000.0, equity=10_000.0, margin=0.0, margin_free=10_000.0,
                          margin_level=0.0, profit=0.0, leverage=100)
        self.symbols = {"EURUSD": eurusd_info(),
                        "GBPUSD": eurusd_info(name="GBPUSD", currency_base="GBP", currency_margin="GBP",
                                              description="Great Britain Pound vs US Dollar"),
                        # Gold: 100 oz per lot, 0.01 quote step worth 1 USD per lot.
                        "XAUUSD": eurusd_info(name="XAUUSD", description="Gold vs US Dollar", digits=2,
                                              point=0.01, trade_tick_size=0.01, trade_tick_value=1.0,
                                              trade_contract_size=100.0, currency_base="XAU",
                                              currency_margin="XAU", spread=25),
                        # Bitcoin: 1 BTC per lot, 0.01 quote step worth 0.01 USD per lot.
                        "BTCUSD": eurusd_info(name="BTCUSD", description="Bitcoin vs US Dollar", digits=2,
                                              point=0.01, trade_tick_size=0.01, trade_tick_value=0.01,
                                              trade_tick_value_profit=0.01, trade_tick_value_loss=0.01,
                                              trade_contract_size=1.0, currency_base="BTC",
                                              currency_margin="BTC", spread=2000)}
        self.ticks = {"EURUSD": self.make_tick(1.10000, spread_points=12, age_s=1),
                      "GBPUSD": self.make_tick(1.27000, spread_points=12, age_s=1),
                      "XAUUSD": self.make_tick(4000.00, spread_points=25, age_s=1, point=0.01),
                      "BTCUSD": self.make_tick(90000.00, spread_points=2000, age_s=1, point=0.01)}
        self.rates: dict[tuple[str, int], list[dict]] = {}
        self.positions: list = []
        self.deals: dict[int, list] = {}
        self.forbidden_calls: list[str] = []
        self.margin_per_lot = 1100.0

    # -- helpers for tests ---------------------------------------------------------------------
    def make_tick(self, bid: float, spread_points: int, age_s: float, point: float = 0.00001):
        digits = max(0, round(-math.log10(point)))
        return NS(bid=bid, ask=round(bid + spread_points * point, digits), last=0.0,
                  time=int(self.now_utc - age_s + self.offset))

    # -- MetaTrader5 API surface -----------------------------------------------------------------
    def initialize(self, *args, **kwargs):
        self.init_calls.append((args, kwargs))
        return self.init_ok

    def shutdown(self):
        self.shutdown_calls += 1
        return True

    def last_error(self):
        return self.init_error if not self.init_ok else (1, "Success")

    def version(self):
        return (500, 5000, "01 Jan 2026")

    def terminal_info(self):
        if not self.terminal_alive:
            return None
        return NS(connected=self.terminal_connected, company="MetaQuotes Ltd.", name="MetaTrader 5",
                  build=5000, ping_last=25_000, trade_allowed=False)

    def account_info(self):
        return self.account if self.terminal_alive else None

    def symbols_total(self):
        return len(self.symbols)

    def symbol_info(self, symbol):
        return self.symbols.get(symbol)

    def symbol_select(self, symbol, enable):
        return symbol in self.symbols

    def symbol_info_tick(self, symbol):
        return self.ticks.get(symbol)

    def copy_rates_from_pos(self, symbol, timeframe, start, count):
        rows = self.rates.get((symbol, timeframe))
        if rows is None:
            return None
        # Rows are stored oldest-first and include the forming bar last; position 0 = newest.
        end = len(rows) - start
        return rows[max(0, end - count):end]

    def positions_total(self):
        return len(self.positions)

    def positions_get(self, ticket=None):
        if ticket is None:
            return tuple(self.positions)
        return tuple(p for p in self.positions if p.ticket == ticket)

    def history_deals_get(self, position=None):
        return tuple(self.deals.get(position, ()))

    def order_calc_profit(self, order_type, symbol, volume, price_open, price_close):
        info = self.symbols[symbol]
        diff = (price_close - price_open) if order_type == self.ORDER_TYPE_BUY else (price_open - price_close)
        return round(diff / info.trade_tick_size * info.trade_tick_value * volume, 2)

    def order_calc_margin(self, order_type, symbol, volume, price):
        return self.margin_per_lot * volume

    # Present on the real module; the read-only facade must never let these through.
    def order_send(self, request):
        self.forbidden_calls.append("order_send")
        return None

    def order_check(self, request):
        self.forbidden_calls.append("order_check")
        return None

    def login(self, *args, **kwargs):
        self.forbidden_calls.append("login")
        return False


def make_rates(*, last_closed_open_utc: int, timeframe_s: int, count: int, offset: int = SERVER_OFFSET,
               start_price: float = 1.1, include_forming: bool = True) -> list[dict]:
    """Contiguous closed bars ending at last_closed_open_utc, optionally followed by a forming bar."""
    rows = []
    first = last_closed_open_utc - (count - 1) * timeframe_s
    total = count + (1 if include_forming else 0)
    for i in range(total):
        t = first + i * timeframe_s + offset
        o = start_price + i * 0.0001
        rows.append({"time": t, "open": o, "high": o + 0.0005, "low": o - 0.0005, "close": o + 0.0002,
                     "tick_volume": 100 + i, "spread": 12, "real_volume": 0})
    return rows
