"""Pure request validation and reconciliation for LiveLimit. No MCP registration."""
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from order_exec import DESK_MAGIC, OrderRejectedError, positive, valid_volume
from symbols import LIVE_DESK_SYMBOLS, SCANNER_DESK_SYMBOLS
import os


def _limit_symbol(symbol):
    pin = os.getenv('DESK_TOP1_WORKER_SYMBOL')
    if pin is None:
        return symbol in LIVE_DESK_SYMBOLS
    return symbol == pin == os.getenv('MT5_ALLOWED_SYMBOLS') and pin in SCANNER_DESK_SYMBOLS


@dataclass(frozen=True)
class LimitPlan:
    cycle: str
    symbol: str
    side: str
    entry: float
    volume: float
    stop: float
    target: float | None
    created_at_s: int  # UTC epoch seconds fixed by the Desk, not supplied by AI

    @property
    def broker_tp(self):
        return 0.0 if self.target is None else self.target

    @property
    def expiration(self):
        return self.created_at_s + 60 * 60

    def _require_active(self, now):
        if not positive(now) or not self.created_at_s <= now < self.expiration:
            raise OrderRejectedError('inactive_limit')

    def _identity(self, constants):
        if (not _limit_symbol(self.symbol)
                or self.side not in ('buy', 'sell') or not isinstance(self.cycle, str)
                or type(self.created_at_s) is not int or self.created_at_s <= 0
                or not all(positive(x) for x in (self.entry, self.volume, self.stop))
                or (self.target is not None and not positive(self.target))):
            raise OrderRejectedError('invalid_limit')
        try:
            cycle = UUID(self.cycle)
        except ValueError as exc:
            raise OrderRejectedError('invalid_cycle') from exc
        if str(cycle) != self.cycle or not cycle.int:
            raise OrderRejectedError('invalid_cycle')
        return dict(symbol=self.symbol, magic=DESK_MAGIC, comment='desk-lim-' + cycle.hex[:20],
                    type=constants.ORDER_TYPE_BUY_LIMIT if self.side == 'buy' else constants.ORDER_TYPE_SELL_LIMIT)

    def placement(self, constants, *, info, risk, now, positions, pending):
        identity = self._identity(constants)
        if positions != () or pending != ():
            raise OrderRejectedError('exposure')
        # SYMBOL_ORDER_LIMIT | SYMBOL_ORDER_SL | SYMBOL_ORDER_TP; SYMBOL_EXPIRATION_SPECIFIED.
        self._require_active(now)
        if (info.name != self.symbol
                or (info.order_mode & 50) != 50 or not (info.expiration_mode & 4)
                or not valid_volume(info, self.volume) or not positive(info.point)
                or not positive(info.trade_tick_size) or info.trade_stops_level < 0):
            raise OrderRejectedError('unsupported_limit')
        if any(Decimal(str(x)) % Decimal(str(info.trade_tick_size)) for x in (self.entry, self.stop, self.broker_tp)):
            raise OrderRejectedError('invalid_price_step')
        sizing, config, tick = risk['sizing'], risk['config'], risk['tick']
        if (risk['approved'] is not True or risk['decision'] != 'RISK_APPROVED' or sizing['approved'] is not True
                or (risk['symbol'], risk['side'], risk['entry_price'], risk['stop_loss_price']) !=
                   (self.symbol, self.side, self.entry, self.stop)
                or risk['volume'] != self.volume or sizing['volume'] != self.volume
                or risk['positions_with_unknown_risk'] != 0 or risk['existing_known_risk'] != 0
                or not risk['account_currency'] or risk['account_currency'] != config['costs_currency']
                or not all(positive(x) for x in (risk['balance'], risk['equity'], sizing['combined_risk'],
                                                 sizing['allowed_risk'], tick['bid'], tick['ask']))
                or not 0 < config['per_trade_risk_pct'] <= 0.01 or not 0 < config['max_total_risk_pct'] <= 0.01
                or not sizing['combined_risk'] <= sizing['allowed_risk'] <= min(risk['balance'], risk['equity']) * min(
                    config['per_trade_risk_pct'], config['max_total_risk_pct'])):
            raise OrderRejectedError('risk')
        buy = self.side == 'buy'
        sign = 1 if buy else -1
        distance = sign * (tick['ask' if buy else 'bid'] - self.entry)
        maximum = config['max_entry_deviation_points'] * info.point
        if self.symbol == 'BTCUSDc':
            maximum = min(maximum, 250)
        gaps = (distance, sign * (self.entry - self.stop))
        if self.target is not None:
            gaps += (sign * (self.target - self.entry),)
        if (tick['fresh'] is not True or not 0 <= tick['age_seconds'] <= 30 or tick['ask'] < tick['bid']
                or not 0 <= tick['spread_points'] <= config['max_spread_points']
                or not 0 < distance <= maximum or min(gaps) <= 0 or min(gaps) < info.trade_stops_level * info.point):
            raise OrderRejectedError('invalid_limit_quote')
        return dict(identity, action=constants.TRADE_ACTION_PENDING, price=self.entry, volume=self.volume,
                    sl=self.stop, tp=self.broker_tp, type_time=constants.ORDER_TIME_SPECIFIED,
                    expiration=self.expiration, type_filling=constants.ORDER_FILLING_RETURN)

    def removal(self, constants, *, journal_ticket, pending, positions, now):
        self._verify_pending(constants, journal_ticket, pending, positions)
        self._require_active(now)
        return dict(action=constants.TRADE_ACTION_REMOVE, order=journal_ticket, symbol=self.symbol, magic=DESK_MAGIC)

    def _verify_pending(self, constants, journal_ticket, pending, positions):
        # The ticket must come from the trusted placement receipt, never from AI output.
        identity = self._identity(constants)
        if (type(journal_ticket) is not int or journal_ticket <= 0 or positions != ()
                or not isinstance(pending, tuple) or len(pending) != 1):
            raise OrderRejectedError('unverified_limit')
        order = pending[0]
        expected = dict(identity, ticket=journal_ticket, price_open=self.entry, sl=self.stop, tp=self.broker_tp,
                        volume_initial=self.volume, volume_current=self.volume, time_expiration=self.expiration,
                        type_time=constants.ORDER_TIME_SPECIFIED, state=constants.ORDER_STATE_PLACED)
        if any(getattr(order, field, None) != value for field, value in expected.items()):
            raise OrderRejectedError('limit_changed')

    def reconcile(self, constants, *, journal_ticket, pending, positions, history, deals):
        """Classify one pinned broker snapshot. UNCERTAIN must block retries and new orders.

        history and deals are scoped to this order ticket by the caller. A missing
        pending row alone is never evidence that a cancellation succeeded.
        """
        if (type(journal_ticket) is not int or journal_ticket <= 0 or
                not all(isinstance(rows, tuple) for rows in (pending, positions, history, deals))):
            return 'UNCERTAIN'
        if pending:
            if history or deals:
                return 'UNCERTAIN'
            try:
                self._verify_pending(constants, journal_ticket, pending, positions)
            except OrderRejectedError:
                return 'UNCERTAIN'
            return 'PENDING'
        if len(history) != 1:
            return 'UNCERTAIN'
        order = history[0]
        expected = dict(self._identity(constants), ticket=journal_ticket, price_open=self.entry,
                        volume_initial=self.volume, sl=self.stop, tp=self.broker_tp,
                        type_time=constants.ORDER_TIME_SPECIFIED, time_expiration=self.expiration)
        if any(getattr(order, k, None) != v for k, v in expected.items()):
            return 'UNCERTAIN'
        state = getattr(order, 'state', None)
        if state in (constants.ORDER_STATE_CANCELED, constants.ORDER_STATE_EXPIRED):
            if positions or deals or getattr(order, 'volume_current', None) != self.volume:
                return 'UNCERTAIN'
            return 'CANCELED' if state == constants.ORDER_STATE_CANCELED else 'EXPIRED'
        if (state != constants.ORDER_STATE_FILLED or getattr(order, 'volume_current', None) != 0
                or len(positions) != 1 or len(deals) != 1):
            return 'UNCERTAIN'
        position, deal = positions[0], deals[0]
        identifier = getattr(order, 'position_id', None)
        price = getattr(deal, 'price', None)
        buy = self.side == 'buy'
        if (type(identifier) is not int or identifier <= 0 or not positive(price)
                or not (self.stop < price <= self.entry if buy else self.entry <= price < self.stop)):
            return 'UNCERTAIN'
        common = dict(symbol=self.symbol, magic=DESK_MAGIC, volume=self.volume)
        fill = dict(common, order=journal_ticket, position_id=identifier, entry=constants.DEAL_ENTRY_IN,
                    type=constants.DEAL_TYPE_BUY if buy else constants.DEAL_TYPE_SELL)
        opened = dict(common, identifier=identifier, price_open=price, sl=self.stop, tp=self.broker_tp,
                      type=constants.POSITION_TYPE_BUY if buy else constants.POSITION_TYPE_SELL)
        for row, fields in ((deal, fill), (position, opened)):
            ticket = getattr(row, 'ticket', None)
            if type(ticket) is not int or ticket <= 0 or any(getattr(row, k, None) != v for k, v in fields.items()):
                return 'UNCERTAIN'
        return 'FILLED'
