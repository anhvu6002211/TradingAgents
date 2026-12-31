"""Extra checks on a portfolio Scanner MARKET candidate. No terminal or write API."""
from decimal import Decimal
from math import isfinite

from market_analysis.quality import read_bars, timestamp
from risk_engine import PORTFOLIO_SYMBOLS, RiskConfig, portfolio_roster
from scanner_shadow import LIMITS
from symbols import describe_specs, env_suffix


class ScannerRejected(ValueError):
    pass


def _number(value):
    return type(value) in (float, int) and isfinite(value)


def structural_stop(bars, side, stop, step):
    """Beyond an unbroken pivot confirmed by two closed bars on each side."""
    if len(bars) < 5 or side not in ('buy', 'sell') or not _number(stop) or stop <= 0:
        return False
    if not _number(step) or step <= 0 or Decimal(str(stop)) % Decimal(str(step)):
        return False
    sign = 1 if side == 'buy' else -1
    levels = [b.low if sign == 1 else -b.high for b in bars[-24:]]
    for i in range(len(levels)-3, 1, -1):
        pivot = levels[i]
        if pivot < min(levels[i-2:i]) and pivot < min(levels[i+1:]):
            return sign * stop <= pivot - step + step * 1e-7
    return False


def check_scanner_entry(snapshot, info, symbol, side, stop, risk, now):
    if symbol in PORTFOLIO_SYMBOLS or symbol not in portfolio_roster() or snapshot.get('symbol') != symbol:
        raise ScannerRejected('scanner_symbol')
    specs = snapshot['specs']
    current = describe_specs(info)
    expected_point = 0.001 if symbol[3:6] == 'JPY' else 0.00001
    fixed = ('point', 'digits', 'trade_tick_size', 'trade_contract_size', 'volume_min', 'volume_max',
             'volume_step', 'currency_base', 'currency_profit', 'currency_margin', 'trade_stops_level', 'trade_freeze_level')
    if (not current['eligible_for_trade_analysis'] or specs.get('eligible_for_trade_analysis') is not True
            or current['name'] != symbol or current['point'] != expected_point
            or current['trade_tick_size'] != expected_point or current['currency_base'] != symbol[:3]
            or current['currency_profit'] != symbol[3:6] or any(current[k] != specs.get(k) for k in fixed)
            or any(not _number(current[k]) or current[k] <= 0 for k in
                   ('trade_tick_value', 'trade_contract_size', 'volume_min', 'volume_max', 'volume_step'))):
        raise ScannerRejected('scanner_contract')
    cfg = risk['config']
    live = RiskConfig.for_symbol(symbol, expected_point)
    if (live.fee_issue('VNC') or cfg.get('costs_per_lot') != live.costs_per_lot
            or risk.get('symbol') != symbol or risk.get('account_currency') != 'VNC' or cfg.get('costs_currency') != 'VNC'
            or cfg.get('costs_setting') != 'MT5_ESTIMATED_COSTS_PER_LOT_' + env_suffix(symbol)
            or not _number(cfg.get('costs_per_lot')) or cfg['costs_per_lot'] < 0):
        raise ScannerRejected('scanner_fees')
    ceiling = min(LIMITS[symbol[:6]][1], cfg['max_spread_points'])
    for tick in (snapshot['tick'], risk['tick']):
        if (tick.get('fresh') is not True or not _number(tick.get('spread_points'))
                or not 0 < tick['spread_points'] <= ceiling or not 0 < tick['bid'] < tick['ask']
                or (tick['ask'] - tick['bid']) / expected_point > ceiling + 1e-6):
            raise ScannerRejected('scanner_spread')
    stamp = timestamp(snapshot['as_of_utc'])
    if not 0 <= now - stamp <= 30 or snapshot.get('analysis_allowed') is not True:
        raise ScannerRejected('scanner_stale')
    confirmed = False
    for tf, period in (('M15', 900), ('H1', 3600)):
        bars = read_bars(snapshot['timeframes'][tf], tf, stamp, now)
        if now - bars[-1].time >= 2 * period:
            raise ScannerRejected('scanner_stale')
        confirmed |= structural_stop(bars, side, stop, expected_point)
    if not confirmed:
        raise ScannerRejected('scanner_structural_stop')
