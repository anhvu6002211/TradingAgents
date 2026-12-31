"""Order execution for MetaTrader 5, deliberately separate from readonly_guard.

ReadOnlyMt5 never exposes order functions, so this module must wrap the raw MetaTrader5
module itself. The boundary is explicit: TradingMt5 has a whitelist of the read functions
it needs for legacy offline simulations. The analysis server does not import this
executor, and the environment can no longer arm it.

Safety rules (fail closed, all enforced here, never delegated to the caller):
- the legacy OrderExecutor cannot send. LiveEntry and LiveLimit are separate one-shot workers;
- a stop-loss price is mandatory on every order;
- volume must be positive and within the broker's volume range;
- the entry is a market order at Bid (sell) or Ask (buy); a deviation in points is allowed;
- every order carries the desk's magic number so its positions are identifiable;
- modify/close only touch positions that carry the desk's magic — manual positions are never modified;
- a stop modification may only tighten the stop (never move it to widen the maximum loss);
- partial close keeps the remaining volume within the broker's volume bounds.
"""
from __future__ import annotations

import logging
import math
import time
from decimal import Decimal
from threading import Lock
from functools import wraps

from bridge_service import Mt5Service
from risk_engine import portfolio_available, portfolio_mode, portfolio_roster, PORTFOLIO_SYMBOLS
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger("mt5-trading")

# The desk's orders carry this magic so they can be told apart from manual ones.
DESK_MAGIC = 26051

# Offline tests supply a simulated sink; never forward a write to the module.
TRADING_FUNCTIONS = frozenset({
    "symbol_info", "symbol_info_tick", "account_info", "positions_get",
    "last_error",
})

FALLBACK_FILLING = ("IOC", "FOK", "RETURN")


class TradingDisabledError(PermissionError):
    """Raised for disabled trading or a submission in the analysis build."""


class OrderRejectedError(RuntimeError):
    """Raised when MT5 rejects an order or the pre-order checks fail."""


@dataclass(frozen=True)
class TradingGate:
    enabled: bool

    @classmethod
    def from_env(cls) -> "TradingGate":
        # No environment flag can grant write access in the analysis build.
        return cls(enabled=False)


class TradingMt5:
    """Offline calculations only. No broker submission method is exposed."""

    __slots__ = ("_module",)

    def __init__(self, module: Any):
        object.__setattr__(self, "_module", module)

    def __getattr__(self, name: str) -> Any:
        if name.isupper():
            return getattr(self._module, name)
        if name in TRADING_FUNCTIONS:
            return getattr(self._module, name)
        raise AttributeError(f"MT5 function '{name}' is not available to the order executor")


def serialized(method):
    @wraps(method)
    def locked(self, *args, **kwargs):
        with self._lock:
            return method(self, *args, **kwargs)
    return locked


def positive(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def valid_volume(info, value):
    return (positive(value) and positive(info.volume_step) and positive(info.volume_min)
            and info.volume_min <= value <= info.volume_max
            and Decimal(str(value)) % Decimal(str(info.volume_step)) == 0)


class LiveEntry:
    """One disposable worker per validated signal. No general-purpose request or edit API."""

    # Fixed by the worker class, never by order fields, the model or the environment.
    _trade_mode = 2
    _account_type = 'real'
    # Post-fill visibility poll. The broker write already happened; this only
    # waits for the resulting position to become readable, never resends.
    confirm_timeout_s = 5.0
    confirm_poll_s = 0.1

    def __init__(self, module, service, pin, authorize):
        self.module = module
        self.service = service
        self.pin = pin
        self.authorize = authorize
        self.attempted = False
        self.fill = None

    def _portfolio(self):
        return self._trade_mode == 2 and portfolio_mode()

    def _book(self, symbol):
        rows = self.module.positions_get()
        if rows is None or not portfolio_available(symbol, [p.symbol for p in rows]):
            raise OrderRejectedError('exposure')
        return sorted((p.symbol, p.ticket, p.identifier, p.type, p.volume, p.sl, p.tp, p.price_open) for p in rows)

    def _ready(self, expires_ms, *, managing=False):
        now = self.service.clock() * 1000
        if type(expires_ms) is not int or not now < expires_ms <= now + 30_000:
            raise OrderRejectedError("expired")
        mt = self.module
        terminal = mt.terminal_info()
        account = mt.account_info()
        if (not terminal or terminal.connected is not True or terminal.trade_allowed is not True
                or terminal.tradeapi_disabled is not False or not account
                or type(account.trade_mode) is not int or account.trade_mode != self._trade_mode
                or account.trade_allowed is not True or account.trade_expert is not True
                or (str(getattr(account, 'login', '')), account.server, account.currency) != self.pin):
            raise TradingDisabledError("account_or_algo")
        if mt.orders_get() != () or (not managing and not self._portfolio() and mt.positions_get() != ()):
            raise OrderRejectedError("exposure")
        return account

    def _confirm_fill(self, *, symbol, buy, price, volume, stop_loss, broker_tp,
                      info, max_deviation_points, portfolio, book):
        """Verify the one new position the broker just filled.

        Broker-normalized SL/TP may differ from the request by a tick and the
        fill price may slip within the configured entry deviation; exact
        float equality locked the desk on correctly filled orders. Anything
        outside those tolerances, a wrong symbol, or volume above the
        approved lot still fails closed with a specific reason code.
        """
        mt = self.module
        point = float(info.point) if positive(getattr(info, 'point', None)) else 0.0
        step = float(info.volume_step) if positive(getattr(info, 'volume_step', None)) else 0.0
        sign = 1 if buy else -1
        deadline = time.monotonic() + max(0.0, self.confirm_timeout_s)
        reason = 'no_position'
        while True:
            positions = mt.positions_get()
            orders = mt.orders_get()
            if positions is None:
                reason = 'positions_unreadable'
            elif orders is None:
                reason = 'orders_unreadable'
            elif orders != ():
                reason = 'pending_orders'
            else:
                blocked = False
                if portfolio:
                    others = sorted((p.symbol, p.ticket, p.identifier, p.type, p.volume, p.sl, p.tp, p.price_open)
                                    for p in positions if p.symbol != symbol)
                    if others != book:
                        reason = 'other_positions_changed'
                        blocked = True
                    else:
                        positions = [p for p in positions if p.symbol == symbol]
                if not blocked:
                    if not positions:
                        reason = 'no_position'
                    elif len(positions) != 1:
                        reason = 'multiple_positions'
                    else:
                        p = positions[0]
                        if p.magic != DESK_MAGIC:
                            reason = 'magic_mismatch'
                        elif p.symbol != symbol:
                            reason = 'symbol_mismatch'
                        elif p.type != (mt.ORDER_TYPE_BUY if buy else mt.ORDER_TYPE_SELL):
                            reason = 'type_mismatch'
                        elif not positive(p.volume) or p.volume > volume + step / 2 + 1e-9:
                            reason = 'volume_above_approved'
                        elif abs(p.volume - volume) > step / 2 + 1e-9:
                            reason = 'volume_mismatch'
                        elif not positive(p.sl) or abs(p.sl - stop_loss) > point + 1e-12 \
                                or sign * (p.price_open - p.sl) <= 0:
                            reason = 'sl_mismatch'
                        elif abs(p.tp - broker_tp) > point + 1e-12 \
                                or (broker_tp > 0 and sign * (p.tp - p.price_open) <= 0):
                            reason = 'tp_mismatch'
                        elif not positive(p.price_open) \
                                or abs(p.price_open - price) > max_deviation_points * point + 1e-12:
                            reason = 'fill_price_deviation'
                        else:
                            return p
            if time.monotonic() >= deadline:
                raise OrderRejectedError(f'unconfirmed:{reason}')
            time.sleep(min(self.confirm_poll_s, max(0.0, deadline - time.monotonic())))

    def open(self, *, symbol, side, entry_price, volume, stop_loss, take_profit, expires_ms, no_fixed_tp=False):
        if (self.attempted or side not in ('buy', 'sell') or type(no_fixed_tp) is not bool
                or not all(positive(x) for x in (entry_price, volume, stop_loss))
                or (no_fixed_tp and (take_profit is not None or self._trade_mode != 2))
                or (not no_fixed_tp and not positive(take_profit))):
            raise OrderRejectedError("invalid_entry")
        broker_tp = 0.0 if no_fixed_tp else float(take_profit)
        mt = self.module
        self.service.conn.ensure()
        self._ready(expires_ms)
        portfolio = self._portfolio()
        book = self._book(symbol) if portfolio else None
        snapshot = self.service.market_snapshot(symbol)
        info = mt.symbol_info(symbol)
        if not info or not valid_volume(info, volume) or snapshot['analysis_allowed'] is not True:
            raise OrderRejectedError("market")
        buy = side == 'buy'
        price = snapshot['tick']['ask' if buy else 'bid']
        sign = 1 if buy else -1
        if not positive(price) or not all(sign * (p - stop_loss) > 0 and
                                          (no_fixed_tp or sign * (broker_tp - p) > 0)
                                          for p in (entry_price, price)):
            raise OrderRejectedError("protection")
        risk = self.service.position_size(symbol, side, price, stop_loss)
        config = risk['config']
        if (risk['decision'] != 'RISK_APPROVED' or risk['approved'] is not True
                or risk['account_type'] != self._account_type or risk['account_currency'] != self.pin[2]
                or config['costs_currency'] != self.pin[2] or not positive(risk['volume'])
                or volume > risk['volume'] or not 0 < config['per_trade_risk_pct'] <= 0.01
                or not 0 < config['max_total_risk_pct'] <= (0.04 if portfolio else 0.01)
                or abs(price - entry_price) > config['max_entry_deviation_points'] * info.point):
            raise OrderRejectedError("risk")
        secondary = portfolio and symbol not in PORTFOLIO_SYMBOLS
        if secondary:
            from scanner_preflight import check_scanner_entry, ScannerRejected
            try:
                check_scanner_entry(snapshot, info, symbol, side, stop_loss, risk, self.service.clock())
            except ScannerRejected as exc:
                raise OrderRejectedError(str(exc)) from exc
        sizing = risk['sizing']
        # Prefer all-or-nothing. Select the broker-supported policy before submission, never retry a send.
        if info.filling_mode & 1:
            filling = mt.ORDER_FILLING_FOK
        elif info.filling_mode & 2:
            filling = mt.ORDER_FILLING_IOC
        else:
            raise OrderRejectedError("filling")
        request = dict(action=mt.TRADE_ACTION_DEAL, symbol=symbol, volume=float(volume),
                       type=mt.ORDER_TYPE_BUY if buy else mt.ORDER_TYPE_SELL, price=float(price),
                       sl=float(stop_loss), tp=broker_tp, magic=DESK_MAGIC, comment='forex-desk',
                       deviation=0, type_time=mt.ORDER_TIME_GTC, type_filling=filling)
        check = mt.order_check(request)
        if check is None or check.retcode != 0:
            raise OrderRejectedError("broker_check")
        if not self.authorize():
            raise TradingDisabledError("revoked")
        account = self._ready(expires_ms)
        if portfolio:
            # A second account-wide proof after authorization, before the one broker write.
            if book != self._book(symbol):
                raise OrderRejectedError('exposure_changed')
            fresh = self.service.position_size(symbol, side, price, stop_loss)
            if (fresh.get('approved') is not True or fresh.get('decision') != 'RISK_APPROVED'
                    or fresh['account_currency'] != self.pin[2] or fresh['account_type'] != self._account_type
                    or fresh['positions_with_unknown_risk'] != 0 or volume > fresh['volume']
                    or fresh['config']['max_total_risk_pct'] != 0.04
                    or fresh['config']['per_trade_risk_pct'] != 0.01):
                raise OrderRejectedError('risk_changed')
            account = self._ready(expires_ms)
            cap = min(account.equity, account.balance)
            s = fresh['sizing']
            if (not positive(account.balance) or not positive(account.equity)
                    or not 0 < s['estimated_risk'] <= s['allowed_risk'] <= cap * 0.01
                    or not 0 <= s['existing_risk'] == fresh['existing_known_risk']
                    or not s['existing_risk'] + s['estimated_risk'] == s['combined_risk'] <= cap * 0.04):
                raise OrderRejectedError('risk_changed')
        elif (not positive(account.balance) or not positive(account.equity) or not positive(sizing['combined_risk'])
                or not sizing['combined_risk'] <= sizing['allowed_risk'] <= min(account.equity, account.balance) * 0.01):
            raise OrderRejectedError("risk_changed")
        if secondary:
            try:
                check_scanner_entry(snapshot, mt.symbol_info(symbol), symbol, side, stop_loss,
                                    fresh, self.service.clock())
            except ScannerRejected as exc:
                raise OrderRejectedError(str(exc)) from exc
        tick = self.service.tick(symbol)
        if (tick['fresh'] is not True or tick['ask' if buy else 'bid'] != price
                or tick['spread_points'] > risk['tick']['spread_points']
                or self.service.clock() * 1000 >= expires_ms):
            raise OrderRejectedError("quote_changed")
        if portfolio and (book != self._book(symbol) or mt.orders_get() != () or self.service.clock() * 1000 >= expires_ms):
            raise OrderRejectedError('exposure_changed')
        if self._trade_mode == 0:
            self._ready(expires_ms)  # Last DEMO identity/exposure check after the tick read.
        self.attempted = True
        result = mt.order_send(request)
        done = (mt.TRADE_RETCODE_DONE, getattr(mt, 'TRADE_RETCODE_DONE_PARTIAL', mt.TRADE_RETCODE_DONE))
        if not result or result.retcode not in done or not result.deal or not result.order:
            retcode = getattr(result, 'retcode', 'none')
            raise OrderRejectedError(f'unconfirmed:retcode_{retcode}')
        p = self._confirm_fill(symbol=symbol, buy=buy, price=price, volume=volume,
                               stop_loss=stop_loss, broker_tp=broker_tp, info=info,
                               max_deviation_points=config['max_entry_deviation_points'],
                               portfolio=portfolio, book=book)
        self.fill = dict(ticket=int(p.ticket), identifier=int(p.identifier), price=float(p.price_open),
                         volume=float(p.volume), sl=float(p.sl), tp=float(p.tp))
        return int(result.deal)


class ScannerDemoEntry(LiveEntry):
    """Market entries only. Never instantiated by the LIVE worker or MCP server."""
    _trade_mode = 0
    _account_type = 'demo'

    def open(self, *, symbol, **order):
        from scanner_hourly import FIVE, NAMES
        if symbol not in NAMES or symbol in FIVE:
            raise OrderRejectedError('outside_scanner')
        return super().open(symbol=symbol, **order)


class LiveLimit:
    """One-shot LIMIT only. No raw request, price edit or market fallback."""

    def __init__(self, module, service, pin, authorize):
        self.module, self.service, self.pin = module, service, pin
        self.authorize = authorize
        self.attempted = False

    def _account(self, writing):
        self.service.conn.ensure()
        terminal = self.module.terminal_info()
        account = self.module.account_info()
        if (not terminal or terminal.connected is not True or not account or account.trade_mode != 2
                or (str(getattr(account, 'login', '')), account.server, account.currency) != self.pin
                or (writing and (terminal.trade_allowed is not True or terminal.tradeapi_disabled is not False
                                 or account.trade_allowed is not True or account.trade_expert is not True))):
            raise TradingDisabledError('account_or_algo')
        return account

    def inspect(self, plan, ticket):
        mt = self.module
        self._account(False)
        if type(ticket) is not int or ticket <= 0:
            raise OrderRejectedError('invalid_ticket')
        pending, positions = mt.orders_get(), mt.positions_get()
        history = mt.history_orders_get(ticket=ticket)
        deals = ()
        if history and len(history) == 1 and history[0].position_id:
            # MT5 history_deals_get(ticket=...) takes a DEAL id, not an order id.
            deals = mt.history_deals_get(position=history[0].position_id)
        state = plan.reconcile(mt, journal_ticket=ticket, pending=pending, positions=positions,
                               history=history, deals=deals)
        self._account(False)
        if state == 'UNCERTAIN':
            raise OrderRejectedError('unconfirmed')
        result = dict(state=state, order=ticket)
        if state == 'FILLED':
            p = positions[0]
            result['fill'] = dict(ticket=p.ticket, identifier=p.identifier, price=p.price_open, deal=deals[0].ticket)
        return result

    def _prepare(self, plan, ticket, expires_ms):
        mt = self.module
        self._account(True)
        now = self.service.clock()
        if type(expires_ms) is not int or not now * 1000 < expires_ms <= now * 1000 + 30000:
            raise OrderRejectedError('expired')
        if ticket is not None:
            tick = self.service.tick(plan.symbol)
            if (tick['fresh'] is not True or tick['ask'] < tick['bid'] or
                    (tick['ask'] <= plan.entry if plan.side == 'buy' else tick['bid'] >= plan.entry)):
                raise OrderRejectedError('quote_changed')
            request = plan.removal(mt, journal_ticket=ticket, pending=mt.orders_get(),
                                   positions=mt.positions_get(), now=self.service.clock())
        else:
            if not 0 <= now - plan.created_at_s < 30:
                raise OrderRejectedError('expired')
            snapshot = self.service.market_snapshot(plan.symbol)
            if snapshot['analysis_allowed'] is not True or snapshot['symbol'] != plan.symbol:
                raise OrderRejectedError('market')
            risk = self.service.position_size(plan.symbol, plan.side, plan.entry, plan.stop)
            if risk['account_type'] != 'real' or risk['account_currency'] != self.pin[2]:
                raise OrderRejectedError('risk')
            request = plan.placement(mt, info=mt.symbol_info(plan.symbol), risk=risk, now=self.service.clock(),
                                     positions=mt.positions_get(), pending=mt.orders_get())
            tick = self.service.tick(plan.symbol)
            account = self._account(True)
            if (not positive(account.balance) or not positive(account.equity)
                    or risk['sizing']['allowed_risk'] > min(account.balance, account.equity) * 0.01
                    or tick['fresh'] is not True or any(tick[k] != risk['tick'][k] for k in ('ask', 'bid'))):
                raise OrderRejectedError('risk_or_quote_changed')
        if self.service.clock() * 1000 >= expires_ms:
            raise OrderRejectedError('expired')
        return request

    def execute(self, plan, ticket, expires_ms):
        if self.attempted:
            raise OrderRejectedError('already_attempted')
        mt = self.module
        request = self._prepare(plan, ticket, expires_ms)
        check = mt.order_check(request)
        if check is None or check.retcode != 0:
            raise OrderRejectedError('broker_check')
        if not self.authorize():
            raise TradingDisabledError('revoked')
        if self._prepare(plan, ticket, expires_ms) != request:
            raise OrderRejectedError('changed')
        self.attempted = True
        result = mt.order_send(request)
        if not result or result.retcode not in (mt.TRADE_RETCODE_DONE, mt.TRADE_RETCODE_PLACED):
            raise OrderRejectedError('unconfirmed')
        return self.inspect(plan, result.order if ticket is None else ticket)


class LiveManagement:
    """One action bound to the exact known fill. Never create or reverse a position."""

    def __init__(self, module, service, pin, authorize):
        self.guard = LiveEntry(module, service, pin, authorize)
        self.attempted = False

    def manage(self, *, symbol, ticket, identifier, deal, side, open_price, initial_sl, initial_volume,
               volume, sl, tp, action, level, expires_ms, m15):
        if (self.attempted or action not in ('TP', 'SL', 'HALF', 'CLOSE') or side not in ('buy', 'sell')
                or not all(type(v) is int and v > 0 for v in (ticket, identifier, deal))
                or not all(positive(v) for v in (open_price, initial_sl, initial_volume, volume, sl))
                or (tp is None and action == 'TP') or (tp is not None and not positive(tp))
                or (not positive(level) if action in ('TP', 'SL') else level is not None)):
            raise OrderRejectedError('invalid_management')
        # The read bridge reports a missing TP as null, MT5 itself as zero.
        tp = 0.0 if tp is None else tp
        mt, service = self.guard.module, self.guard.service
        service.conn.ensure()
        self.guard._ready(expires_ms, managing=True)
        snapshot = service.market_snapshot(symbol)
        info = mt.symbol_info(symbol)
        if (snapshot['analysis_allowed'] is not True or not valid_volume(info, volume)
                or not m15 or snapshot['timeframes']['M15']['quality']['last_closed_close_utc'] != m15):
            raise OrderRejectedError('market')
        config = service._risk_config(symbol, info.point)
        if config.fee_issue(self.guard.pin[2]):
            raise OrderRejectedError('fees')
        buy = side == 'buy'
        sign = 1 if buy else -1
        direction = mt.ORDER_TYPE_BUY if buy else mt.ORDER_TYPE_SELL
        risk = sign * (open_price - initial_sl)
        if risk <= 0 or sign * (sl - initial_sl) < 0 or volume not in (initial_volume, initial_volume / 2):
            raise OrderRejectedError('invalid_plan')

        def target_rows():
            rows = mt.positions_get()
            if not self.guard._portfolio() or rows is None:
                return rows
            if symbol not in portfolio_roster() or any(
                    p.symbol != symbol and (p.ticket == ticket or p.identifier == identifier) for p in rows):
                raise OrderRejectedError('unexpected_identity')
            return tuple(p for p in rows if p.symbol == symbol)

        def prepare():
            tick = service.tick(symbol)
            if tick['fresh'] is not True or not 0 <= tick['spread_points'] <= config.max_spread_points:
                raise OrderRejectedError('quote')
            price = tick['bid' if buy else 'ask']
            if not positive(price) or not sign * (price - sl) > 0 or (tp and not sign * (tp - price) > 0):
                raise OrderRejectedError('protection')
            rows = target_rows()
            if not rows or len(rows) != 1:
                raise OrderRejectedError('exposure')
            p = rows[0]
            if (p.magic, p.ticket, p.identifier, p.symbol, p.type, p.price_open, p.volume, p.sl, p.tp) != (
                    DESK_MAGIC, ticket, identifier, symbol, direction, open_price, volume, sl, tp):
                raise OrderRejectedError('position_changed')
            history = mt.history_deals_get(position=identifier)
            if not history or any(d.magic != DESK_MAGIC or d.symbol != symbol for d in history):
                raise OrderRejectedError('unknown_history')
            entries = [d for d in history if d.entry == mt.DEAL_ENTRY_IN]
            exits = [d for d in history if d.entry == mt.DEAL_ENTRY_OUT]
            if (len(entries) != 1 or entries[0].ticket != deal or entries[0].volume != initial_volume
                    or entries[0].type != direction or entries[0].order != identifier
                    or len(history) != len(entries) + len(exits) or len(exits) != int(volume != initial_volume)
                    or (exits and exits[0].volume != initial_volume / 2)):
                raise OrderRejectedError('history_changed')
            fee = max(config.costs_per_lot * volume,
                      sum(abs(d.commission) + abs(d.fee) for d in history)) + max(0, -p.swap)

            def protected(stop):
                value = mt.order_calc_profit(direction, symbol, float(volume), open_price, float(stop))
                return value is not None and math.isfinite(value) and value >= fee

            request = dict(position=ticket, symbol=symbol, magic=DESK_MAGIC, comment='forex-desk-manage')
            if action in ('TP', 'SL'):
                new_sl, new_tp = (sl, level) if action == 'TP' else (level, tp)
                margin = max(info.trade_stops_level, info.trade_freeze_level) * info.point
                if (not positive(info.trade_tick_size) or Decimal(str(level)) % Decimal(str(info.trade_tick_size))
                        or sign * (price - new_sl) <= margin or (new_tp and sign * (new_tp - price) <= margin)
                        or (action == 'SL' and sign * (new_sl - sl) <= 0)
                        or (action == 'TP' and (tp == new_tp or not protected(new_tp)))
                        or (action == 'TP' and sign * (new_tp - tp) > 0 and not protected(sl))):
                    raise OrderRejectedError('unsafe_levels')
                return dict(request, action=mt.TRADE_ACTION_SLTP, sl=float(new_sl), tp=float(new_tp))
            size = volume if action == 'CLOSE' else volume / 2
            if action == 'HALF' and (exits or not valid_volume(info, size) or not protected(sl)
                    or sign * (price - open_price) < risk or not positive(p.profit - fee)):
                raise OrderRejectedError('half_not_safe')
            if not info.filling_mode & 3:
                raise OrderRejectedError('filling')
            return dict(request, action=mt.TRADE_ACTION_DEAL, price=float(price), volume=float(size),
                        type=mt.ORDER_TYPE_SELL if buy else mt.ORDER_TYPE_BUY, deviation=0,
                        type_filling=mt.ORDER_FILLING_FOK if info.filling_mode & 1 else mt.ORDER_FILLING_IOC,
                        type_time=mt.ORDER_TIME_GTC)

        request = prepare()
        check = mt.order_check(request)
        if check is None or check.retcode != 0 or not self.guard.authorize():
            raise OrderRejectedError('check_or_revoked')
        if prepare() != request:
            raise OrderRejectedError('quote_changed')
        self.guard._ready(expires_ms, managing=True)
        self.attempted = True
        result = mt.order_send(request)
        if not result or result.retcode != mt.TRADE_RETCODE_DONE or mt.orders_get() != ():
            raise OrderRejectedError('unconfirmed')
        rows = target_rows()
        if action in ('HALF', 'CLOSE') and (not result.deal or result.volume != request['volume']):
            raise OrderRejectedError('unconfirmed')
        if action == 'CLOSE':
            if rows != ():
                raise OrderRejectedError('unconfirmed')
        else:
            if not rows or len(rows) != 1:
                raise OrderRejectedError('unconfirmed')
            p = rows[0]
            if (p.ticket, p.identifier, p.symbol, p.magic, p.type, p.volume, p.sl, p.tp) != (
                    ticket, identifier, symbol, DESK_MAGIC, direction, volume / 2 if action == 'HALF' else volume,
                    request.get('sl', sl), request.get('tp', tp)):
                raise OrderRejectedError('unconfirmed')
        return ticket


class OrderExecutor:
    """Places the desk's confirmed orders. Every rule fails closed."""

    def __init__(self, module: Any, gate: TradingGate, service: Mt5Service):
        self.mt5 = TradingMt5(module)
        self.gate = gate
        self.service = service
        self._lock = Lock()
        self._unverified_entry = False
        self._partial_attempts: set[int] = set()

    def _submit(self, request):
        raise TradingDisabledError("Analysis-only build; submission is unavailable")

    def _require_flat(self):
        if self._unverified_entry:
            raise OrderRejectedError("previous entry unverified; reconcile in MT5 before restarting")
        positions = self.mt5.positions_get()
        if positions is None or len(positions) != 0:
            raise OrderRejectedError("cannot confirm account has zero open positions")

    @serialized
    def place_order(
        self,
        *,
        symbol: str,
        side: str,
        volume: float,
        stop_loss: float,
        take_profit: float | None = None,
        deviation_points: int = 30,
        entry_price: float | None = None,
    ) -> dict[str, Any]:
        if not self.gate.enabled:
            raise TradingDisabledError(
                "Order placement is disabled: analysis-only build"
            )
        if side not in {"buy", "sell"}:
            raise OrderRejectedError(f"side must be buy or sell, got {side!r}")
        if not all(positive(v) for v in (volume, entry_price, stop_loss)):
            raise OrderRejectedError("positive finite volume, approved entry and protective stop required")
        if take_profit is not None and not positive(take_profit):
            raise OrderRejectedError("invalid target")
        if type(deviation_points) is not int or deviation_points < 0:
            raise OrderRejectedError("invalid deviation")
        mt5 = self.mt5
        self.service.conn.ensure()
        self._require_flat()
        info = mt5.symbol_info(symbol)
        if info is None or not valid_volume(info, volume):
            raise OrderRejectedError("unknown symbol or volume outside broker bounds/step")
        account = mt5.account_info()
        if account is None:
            raise OrderRejectedError("account unavailable")
        order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        for filling in FALLBACK_FILLING:
            snapshot = self.service.market_snapshot(symbol)
            if snapshot.get("analysis_allowed") is not True:
                raise OrderRejectedError("market snapshot not eligible for execution")
            quote = "ask" if side == "buy" else "bid"
            price = snapshot["tick"][quote]
            if not positive(price) or (take_profit is not None and not (
                    take_profit > price if side == "buy" else take_profit < price)):
                raise OrderRejectedError("invalid price or target direction")
            risk = self.service.position_size(symbol, side, price, stop_loss)
            if (risk.get("decision") != "RISK_APPROVED" or risk.get("approved") is not True
                    or not positive(risk.get("volume")) or volume > risk["volume"]):
                raise OrderRejectedError("final risk check rejected volume or setup")
            limits = risk["config"]
            if abs(price - entry_price) > limits["max_entry_deviation_points"] * info.point:
                raise OrderRejectedError("entry moved beyond allowed deviation")
            current = mt5.account_info()
            if current is None or not getattr(account, "login", None) or (
                getattr(current, "login", None), current.server
            ) != (getattr(account, "login"), account.server):
                raise OrderRejectedError("account changed during preflight")
            self._require_flat()
            request = {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": symbol,
                "volume": volume,
                "type": order_type,
                "price": price,
                "sl": float(stop_loss),
                "tp": float(take_profit) if take_profit else 0.0,
                "deviation": min(deviation_points, int(limits["slippage_points"])),
                "magic": DESK_MAGIC,
                "comment": "forex-desk",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": getattr(mt5, f"ORDER_FILLING_{filling}"),
            }
            self._unverified_entry = True
            result = self._submit(request)
            if result is None:
                raise OrderRejectedError(f"order_send returned None: {mt5.last_error()}")
            retcode = int(result.retcode)
            # TRADE_RETCODE_INVALID_FILL means this filling mode is not the broker's; try the next.
            if retcode == mt5.TRADE_RETCODE_INVALID_FILL:
                self._unverified_entry = False
                logger.info("filling %s rejected for %s; trying the next mode", filling, symbol)
                continue
            break
        else:
            raise OrderRejectedError("no filling mode accepted by the broker")

        if retcode != mt5.TRADE_RETCODE_DONE:
            raise OrderRejectedError(
                f"order rejected by MT5: retcode {retcode} ({_retcode_name(mt5, retcode)})"
            )
        visible = mt5.positions_get()
        if visible and any(p.magic == DESK_MAGIC and p.symbol == symbol for p in visible):
            self._unverified_entry = False
        logger.info(
            "order done: %s %s %.2f @ %s sl %s tp %s deal %s",
            side, symbol, volume, price, stop_loss, take_profit, result.deal,
        )
        return {
            "placed": True,
            "symbol": symbol,
            "side": side,
            "volume": volume,
            "price": price,
            "stop_loss": float(stop_loss),
            "take_profit": float(take_profit) if take_profit else None,
            "retcode": retcode,
            "deal_ticket": int(result.deal) if result.deal else None,
            "order_ticket": int(result.order) if result.order else None,
            "comment": result.comment if result.comment else "",
        }

    # ---- position management (same gate, same rules: desk-owned positions only) ------------

    def _desk_position(self, ticket: int) -> tuple[Any, Any]:
        """The open position with this ticket that carries the desk's magic, or an error."""
        if not self.gate.enabled:
            raise TradingDisabledError(
                "Position management is disabled: analysis-only build"
            )
        self.service.conn.ensure()
        mt5 = self.mt5
        positions = mt5.positions_get(ticket=ticket)
        if not positions:
            raise OrderRejectedError(f"no open position with ticket {ticket}")
        position = positions[0]
        if int(position.magic) != DESK_MAGIC:
            raise OrderRejectedError(
                f"position {ticket} does not belong to the desk (magic {int(position.magic)}); refusing"
            )
        if self.service.market_snapshot(position.symbol).get("analysis_allowed") is not True:
            raise OrderRejectedError("invalid market snapshot for position management")
        return mt5, position

    @serialized
    def modify_position(
        self, *, ticket: int, stop_loss: float, take_profit: float | None = None
    ) -> dict[str, Any]:
        """Modify SL/TP of a desk-owned position. The stop may only tighten, never widen the loss."""
        mt5, position = self._desk_position(ticket)
        if not positive(stop_loss):
            raise OrderRejectedError("a positive stop-loss price is mandatory")
        is_buy = position.type == mt5.POSITION_TYPE_BUY
        current_sl = float(position.sl) if position.sl else None
        if current_sl:
            # A buy's protective stop sits below the price: raising it tightens protection.
            # A sell's protective stop sits above: lowering it tightens protection.
            tighter = stop_loss > current_sl if is_buy else stop_loss < current_sl
            if not tighter:
                raise OrderRejectedError(
                    f"refusing to widen the stop: current {current_sl}, proposed {stop_loss}"
                )
        price_now = float(position.price_current)
        # The new stop must sit on the protective side of the current price.
        if not positive(price_now) or not positive(current_sl):
            raise OrderRejectedError("missing price or existing protective stop")
        if take_profit is not None and (not positive(take_profit) or not (
                take_profit > price_now if is_buy else take_profit < price_now)):
            raise OrderRejectedError("invalid target for current market")
        if is_buy and stop_loss >= price_now:
            raise OrderRejectedError(f"buy stop-loss {stop_loss} must be below the price {price_now}")
        if not is_buy and stop_loss <= price_now:
            raise OrderRejectedError(f"sell stop-loss {stop_loss} must be above the price {price_now}")
        request = {
            "action": mt5.TRADE_ACTION_SLTP,
            "position": ticket,
            "symbol": position.symbol,
            "sl": float(stop_loss),
            "tp": float(take_profit) if take_profit else float(position.tp or 0.0),
        }
        result = self._submit(request)
        if result is None:
            raise OrderRejectedError(f"order_send returned None: {mt5.last_error()}")
        retcode = int(result.retcode)
        if retcode != mt5.TRADE_RETCODE_DONE:
            raise OrderRejectedError(f"modify rejected by MT5: retcode {retcode} ({_retcode_name(mt5, retcode)})")
        return {
            "modified": True, "ticket": ticket, "symbol": position.symbol,
            "stop_loss": float(stop_loss),
            "take_profit": float(request["tp"]) if request["tp"] else None,
            "previous_stop_loss": current_sl, "retcode": retcode,
        }

    @serialized
    def close_position(self, *, ticket: int, volume: float | None = None) -> dict[str, Any]:
        """Close a desk-owned position fully, or partially by a positive volume below the open volume."""
        mt5, position = self._desk_position(ticket)
        is_buy = position.type == mt5.POSITION_TYPE_BUY
        info = mt5.symbol_info(position.symbol)
        if info is None:
            raise OrderRejectedError(f"symbol {position.symbol} specs unavailable")
        open_volume = float(position.volume)
        close_volume = open_volume
        if volume is not None:
            if not valid_volume(info, volume) or volume * 2 != open_volume:
                raise OrderRejectedError("partial close must be exactly half, valid for broker step and minimum")
            identifier = int(getattr(position, "identifier", ticket))
            deals = self.service.conn.ensure().history_deals_get(position=identifier)
            if (identifier in self._partial_attempts or not deals
                    or any(getattr(d, "entry", None) != mt5.DEAL_ENTRY_IN for d in deals)):
                raise OrderRejectedError("partial exit already attempted, or entry history unverified")
            net = position.profit + position.swap + sum(d.commission + d.fee for d in deals)
            if not positive(net):
                raise OrderRejectedError("partial profit-taking requires a positive net floating result")
            close_volume = volume
        tick = mt5.symbol_info_tick(position.symbol)
        if tick is None:
            raise OrderRejectedError(f"no tick for {position.symbol}")
        price = float(tick.bid if is_buy else tick.ask)
        if not positive(price):
            raise OrderRejectedError("invalid close price")
        if volume is not None:
            self._partial_attempts.add(identifier)
        for filling in FALLBACK_FILLING:
            request = {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": position.symbol,
                "volume": close_volume,
                "type": mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY,
                "position": ticket,
                "price": price,
                "magic": DESK_MAGIC,
                "comment": "forex-desk-close",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": getattr(mt5, f"ORDER_FILLING_{filling}"),
            }
            result = self._submit(request)
            if result is None:
                raise OrderRejectedError(f"order_send returned None: {mt5.last_error()}")
            retcode = int(result.retcode)
            if retcode == mt5.TRADE_RETCODE_INVALID_FILL:
                continue
            break
        else:
            raise OrderRejectedError("no filling mode accepted by the broker")
        if retcode != mt5.TRADE_RETCODE_DONE:
            raise OrderRejectedError(f"close rejected by MT5: retcode {retcode} ({_retcode_name(mt5, retcode)})")
        return {
            "closed": True, "ticket": ticket, "symbol": position.symbol,
            "volume_closed": close_volume,
            "volume_remaining": round(open_volume - close_volume, 8),
            "price": price, "retcode": retcode,
            "deal_ticket": int(result.deal) if result.deal else None,
        }


def _retcode_name(mt5: Any, retcode: int) -> str:
    for name in dir(mt5):
        if name.startswith("TRADE_RETCODE_") and getattr(mt5, name) == retcode:
            return name.removeprefix("TRADE_RETCODE_")
    return "UNKNOWN"
