"""Read-only Desk display. No account IDs, position IDs or individual fills leave this module."""
from collections import defaultdict
from datetime import datetime, timezone
from math import isclose, isfinite, fsum


def _amount(value):
    if type(value) not in (int, float) or not isfinite(value):
        raise ValueError('invalid amount')
    return float(value)


def summarize(deals, balance, now, offset):
    day = int(now // 86400) * 86400
    week = day - datetime.fromtimestamp(day, timezone.utc).weekday() * 86400
    rows, seen = [], set()
    groups = defaultdict(list)
    for d in deals:
        stamp = d.time - offset
        if not isfinite(stamp) or stamp > now or d.ticket in seen:
            raise ValueError('inconsistent history')
        seen.add(d.ticket)
        net = fsum(_amount(x) for x in (d.profit, d.swap, d.commission, d.fee))
        trade = d.type in (0, 1)  # DEAL_TYPE_BUY / SELL; balance operations are not trades
        rows.append((stamp, net, trade, d.type))
        if trade:
            if not d.position_id or _amount(d.volume) <= 0:
                raise ValueError('unknown fill')
            groups[d.position_id].append((stamp, d.ticket, d.entry, d.volume, net))

    def pct(start):
        # Do not mistake deposits, withdrawals or corrections for trading P/L.
        period = [row for row in rows if row[0] >= start]
        if any(not trade and kind != 2 for _, _, trade, kind in period):
            return None
        initial = balance - fsum(x[1] for x in period)
        return round(100 * fsum(x[1] for x in period if x[2]) / initial, 8) if initial > 0 else None

    closed = []
    for fills in groups.values():
        fills.sort()
        if fills[-1][2] not in (1, 2, 3):
            continue
        qty = fsum(vol if entry == 0 else -vol for _, _, entry, vol, _ in fills)
        if any(row[2] == 2 for row in fills) or qty < -1e-8:
            # Reversal or entry outside the window: outcome cannot be reconstructed.
            closed.append((*fills[-1][:2], None))
        elif isclose(qty, 0, abs_tol=1e-8):
            closed.append((*fills[-1][:2], fsum(row[4] for row in fills)))
    losses, last = 0, None
    for stamp, _, net in sorted(closed, reverse=True):
        if net is None:
            losses = None
            break
        if net >= 0:
            break
        last = last or stamp
        losses += 1
    return {'dayPct': pct(day), 'weekPct': pct(week), 'losses': losses,
            'lastLossMs': int(last * 1000) if last and losses else None}


def capital_snapshot(service):
    mt = service.conn.ensure()
    now = service.clock()
    account = mt.account_info()
    if not account or account.currency != 'VNC':
        return None
    result = {'equity': _amount(account.equity), 'at': int(now * 1000)}
    try:
        from symbols import allowed_symbols
        offset, _ = service.conn.server_utc_offset(allowed_symbols())
        if type(offset) is not int or abs(offset) > 14 * 3600:
            return result
        end = int(now + offset)
        deals = mt.history_deals_get(end - 30 * 86400, end)
        if deals is not None:
            result.update(summarize(deals, _amount(account.balance), now, offset))
    except Exception:
        # An unavailable history must not be interpreted as zero losses.
        pass
    return result
