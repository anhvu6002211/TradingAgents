"""One-shot scanner history export. Default: offline plan. No background service."""
import argparse
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from types import SimpleNamespace

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis.quality import InvalidData, PERIODS, number, timestamp, utc
from market_analysis.regime import MIN_BARS
from market_analysis.scanner import UNIVERSE
from readonly_guard import ReadOnlyMt5
from scanner_oos import LEGACY, evaluate, load_history, _rows
from symbols import allowed_symbols

ROOT = Path(__file__).resolve().parents[1] / '.forex-desk' / 'scanner-history'
DAY = 86400
CHUNK = 7 * DAY
DEMO_START = int(timestamp('2025-01-01T00:00:00Z'))
LIMITS = ('fee_points', 'max_volume', 'max_spread')


def _names(suffix, allowed):
    if not re.fullmatch(r'[A-Za-z0-9._#-]{0,8}', suffix):
        raise InvalidData('INVALID_SUFFIX')
    return [s + suffix for s in UNIVERSE if s + suffix in allowed]


def _plain(value):
    return value.item() if hasattr(value, 'item') else value


def _bar(raw, period, offset):
    start = _plain(raw['time'])
    if type(start) is not int or start <= offset or (start - offset) % min(3600, period):
        raise InvalidData('MISALIGNED_TIME')
    o, h, low, c = [number(_plain(raw[k]), positive=True) for k in ('open', 'high', 'low', 'close')]
    if not low <= min(o, c) <= max(o, c) <= h:
        raise InvalidData('INVALID_OHLC')
    volume, spread = _plain(raw['tick_volume']), _plain(raw['spread'])
    if any(type(n) is not int or not 0 <= n <= 2**53 - 1 for n in (volume, spread)):
        raise InvalidData('INVALID_VOLUME_OR_SPREAD')
    return start - offset, dict(open=o, high=h, low=low, close=c, tick_volume=volume, spread_points=spread)


def _series(handle, symbol, tf, start, end, offset, output):
    period = PERIODS[tf]
    first = previous = last_row = None
    gaps = []
    count = duplicates = forming = 0
    for left in range(start, end, CHUNK):
        right = min(left + CHUNK, end)
        api = handle()
        # MT5 date_to is inclusive. A chunk boundary may lie inside an H4 candle.
        rates = api.copy_rates_range(symbol, getattr(api, 'TIMEFRAME_' + tf),
                                     datetime.fromtimestamp(left + offset, timezone.utc),
                                     datetime.fromtimestamp(right + offset - 1, timezone.utc))
        if rates is None:
            raise InvalidData('HISTORY_READ_FAILED')
        for raw in rates:
            at, row = _bar(raw, period, offset)
            if not left <= at < right:
                raise InvalidData('OUT_OF_RANGE')
            if at + period > end:
                forming += 1
                continue
            if previous is not None:
                if at == previous and row == last_row:
                    duplicates += 1
                    continue
                if at < previous + period:
                    raise InvalidData('CONFLICT_OR_OVERLAP')
                if at > previous + period:
                    gaps.append([utc(previous + period), utc(at)])
            else:
                first = at
            output.write(json.dumps(dict(symbol=symbol, timeframe=tf, time_utc=utc(at), **row),
                                    separators=(',', ':'), allow_nan=False) + '\n')
            previous, last_row = at, row
            count += 1
    return {'count': count, 'duplicates': duplicates, 'excluded_unclosed': forming, 'gaps': gaps,
            'first_open': utc(first) if count else None, 'last_close': utc(previous + period) if count else None,
            'edge_gap': not count or first - start >= period or end - previous >= 2 * period}


def _limits(data, names, suffix):
    if data is None:
        return {s: dict.fromkeys(LIMITS) for s in names}
    if data['suffix'] != suffix or set(data['symbols']) != set(names):
        raise InvalidData('ASSUMPTIONS_UNIVERSE_MISMATCH')
    cleaned = {}
    for name in names:
        spec = data['symbols'][name]
        clean = {k: number(spec[k], positive=k == 'max_volume') for k in LIMITS}
        calendar = {}
        for tf, windows in spec.get('closed_intervals', {}).items():
            if tf not in ('H1', 'H4') or not isinstance(windows, list):
                raise InvalidData('INVALID_CALENDAR')
            calendar[tf] = []
            for a, b in windows:
                x, y = timestamp(a), timestamp(b)
                if not 0 < y - x <= 72 * 3600 or (y - x) % PERIODS[tf]:
                    raise InvalidData('INVALID_CALENDAR')
                calendar[tf].append([utc(x), utc(y)])
        cleaned[name] = {**clean, 'closed_intervals': calendar}
    return cleaned


def _save(folder, name, data):
    payload = json.dumps(data, allow_nan=False, indent=2)
    with (folder / (name + '.part')).open('x', encoding='utf-8') as out:
        out.write(payload + '\n')
    (folder / (name + '.part')).rename(folder / name)


def collect(handle, folder, names, suffix, start, end, offset, limits, source):
    specs = {'suffix': suffix, 'symbols': {}}
    report = {'source': source, 'start_utc': utc(start), 'end_utc': utc(end), 'offset_seconds': offset,
              'requested': names, 'unavailable': [], 'series': {}, 'warnings': [], 'oos': 'NOT_REQUESTED'}
    with (folder / 'bars.jsonl.part').open('x', encoding='utf-8', newline='\n') as out:
        for name in names:
            info = handle().symbol_info(name)
            if info is None:
                report['unavailable'].append(name)
                continue
            if info.name != name:
                raise InvalidData('SYMBOL_MISMATCH')
            contract = {k: number(_plain(getattr(info, k)), positive=True)
                        for k in ('point', 'trade_tick_size', 'volume_min')}
            specs['symbols'][name] = {**contract, **limits[name]}
            report['series'][name] = {tf: _series(handle, name, tf, start, end, offset, out) for tf in PERIODS}
    if not specs['symbols']:
        raise InvalidData('NO_AVAILABLE_SYMBOLS')
    coverage = [v for series in report['series'].values() for v in series.values()]
    if not any(v['count'] for v in coverage):
        raise InvalidData('EMPTY_HISTORY')
    if report['unavailable']:
        report['warnings'].append('UNAVAILABLE_SYMBOLS')
    if any(v['count'] < MIN_BARS for v in coverage):
        report['warnings'].append('SHORT_HISTORY')
    if any(v['gaps'] or v['edge_gap'] for v in coverage):
        report['warnings'].append('REVIEW_GAPS')
    if any(v['fee_points'] is None for v in limits.values()):
        report['warnings'].append('MISSING_ASSUMPTIONS')
    (folder / 'bars.jsonl.part').rename(folder / 'bars.jsonl')
    _save(folder, 'specs.json', specs)
    return report, specs


class _Demo:
    """Six synthetic series sharing the same UTC grid, never a fallback for MT5."""
    TIMEFRAME_H4, TIMEFRAME_H1, TIMEFRAME_M15 = 14400, 3600, 900

    def symbol_info(self, name):
        return SimpleNamespace(name=name, point=0.01, trade_tick_size=0.01, volume_min=0.01)

    def copy_rates_range(self, symbol, period, left, right):
        for at in range(int(left.timestamp()), int(right.timestamp()) + 1, period):
            o = 100000 + (at - DEMO_START) // 900 * 20
            c = o + period // 900 * 20
            yield dict(time=at, open=o / 100, close=c / 100, high=(c + 3) / 100, low=(o - 3) / 100,
                       tick_volume=100 * (period // 900), spread=1 if symbol.startswith('EURJPY') else 10)


def _pin_issues():
    issues = []
    if os.getenv('MT5_TRADING_ENABLED') != '0':
        issues.append('TRADING_OFF_NOT_CONFIRMED')
    if os.getenv('MT5_PASSWORD'):
        issues.append('CREDENTIALS_NOT_ALLOWED')
    if (not os.getenv('MT5_TERMINAL_PATH', '').strip() or not os.getenv('MT5_LOGIN', '').isdecimal()
            or not os.getenv('MT5_SERVER', '').strip() or os.getenv('MT5_READONLY_ACCOUNT') not in ('real', 'demo')):
        issues.append('INCOMPLETE_READONLY_PINS')
    return issues


def _connection():
    # No terminal discovery, credential arguments, account switching or automatic retries.
    if _pin_issues():
        raise InvalidData('PINNED_READONLY_REQUIRED')
    from mt5_connection import Mt5Connection
    return Mt5Connection(max_attempts=1)


def _plan(args, names):
    """Local prerequisites only. Never infer broker availability or permissions."""
    blockers = _pin_issues()
    if not names:
        blockers.append('NO_SUFFIX_MATCH')
    if args.offset_hours is None or not -14 <= args.offset_hours <= 14:
        blockers.append('OFFSET_REQUIRED_OR_INVALID')
    now = int(time.time())
    if args.start is None and args.end is None:
        end = now // DAY * DAY
        start = end - 30 * DAY
    else:
        start, end = timestamp(args.start), timestamp(args.end)
        if start % 900 or end % 900 or not 0 < end - start <= 366 * DAY or end > now:
            raise InvalidData('INVALID_CLOSED_WINDOW')
    legacy = {s + args.suffix for s in LEGACY}
    missing = sorted(legacy - set(names))
    extras = len(set(names) - legacy)
    needed = []
    if missing or not extras:
        needed.append('REQUIRE_LEGACY_FIVE_PLUS_EXTRA')
    if not args.assumptions:
        needed.append('MISSING_ASSUMPTIONS')
    else:
        _read_limits(args, names)
    if not args.split:
        needed.append('SPLIT_REQUIRED')
    else:
        split = timestamp(args.split)
        if split % 900 or not start + MIN_BARS * PERIODS['H4'] < split < end:
            needed.append('INVALID_OOS_SPLIT')
    return {'mode': 'PLAN_ONLY', 'symbols': names, 'frames': list(PERIODS), 'connected': False,
            'allowlist_source': 'EXPLICIT' if os.getenv('MT5_ALLOWED_SYMBOLS', '').strip() else 'DEFAULT',
            'start_utc': utc(start), 'end_utc': utc(end), 'missing_legacy': missing, 'extra_count': extras,
            'blockers': blockers, 'oos_requirements': needed}


def _read_limits(args, names):
    data = None
    if args.assumptions:
        if args.assumptions.drive.startswith('\\\\') or not args.assumptions.is_file():
            raise InvalidData('LOCAL_ASSUMPTIONS_REQUIRED')
        data = json.loads(args.assumptions.read_text(encoding='utf-8-sig'))
    return _limits(data, names, args.suffix)


def _run(args, root):
    if args.pilot_30d and not args.demo:
        raise InvalidData('PILOT_REQUIRES_DEMO')
    if args.demo:
        if any(v is not None for v in (args.start, args.end, args.offset_hours, args.assumptions, args.split)):
            raise InvalidData('DEMO_HAS_FIXED_INPUTS')
        names = _names(args.suffix, {s + args.suffix for s in (*LEGACY, 'EURJPY')})
        days, split_day = (30, 21) if args.pilot_30d else (9, 7)
        start, end, offset = DEMO_START, DEMO_START + days * DAY, 0
        split = utc(start + split_day * DAY)
        limits = {s: dict(fee_points=0.5, max_volume=0.05, max_spread=5) for s in names}
        source = 'SIMULATED'
    else:
        names = _names(args.suffix, allowed_symbols())
        if not args.collect_readonly:
            return _plan(args, names)
        if not names or args.offset_hours is None or not -14 <= args.offset_hours <= 14:
            raise InvalidData('CHECK_READ_ALLOWLIST_AND_OFFSET')
        start, end = timestamp(args.start), timestamp(args.end)
        if start % 900 or end % 900 or not 0 < end - start <= 366 * DAY or end > time.time():
            raise InvalidData('INVALID_CLOSED_WINDOW')
        start, end, offset = int(start), int(end), args.offset_hours * 3600
        split = args.split
        if split and (not args.assumptions or timestamp(split) % 900 or not start < timestamp(split) < end
                      or not {s + args.suffix for s in LEGACY} < set(names)):
            raise InvalidData('INVALID_OOS_REQUEST')
        limits = _read_limits(args, names)
        source = 'MT5_READONLY'
    connection = None if args.demo else _connection()
    root.mkdir(exist_ok=True, parents=True)
    folder = Path(tempfile.mkdtemp(prefix=source.lower() + '-', dir=root))
    if args.demo:
        api = ReadOnlyMt5(_Demo())

        def handle():
            return api
    else:
        def handle():
            api = connection.ensure()
            if not isinstance(api, ReadOnlyMt5) or connection.reconnects:
                raise InvalidData('CONNECTION_CHANGED')
            account = api.account_info()
            if (getattr(account, 'server', None) != os.environ['MT5_SERVER'] or
                    str(getattr(account, 'login', None)) != os.environ['MT5_LOGIN']):
                raise InvalidData('PIN_MISMATCH')
            return api
    try:
        report, specs = collect(handle, folder, names, args.suffix, start, end, offset, limits, source)
        handle()  # Final pin check before marking this run complete.
    finally:
        if connection is not None:
            connection.shutdown()
    if split:
        report['split_utc'] = utc(timestamp(split))
        if any(w != 'REVIEW_GAPS' for w in report['warnings']):
            report['oos'] = 'BLOCKED_INCOMPLETE_INPUTS'
        else:
            try:
                history = load_history(_rows(folder / 'bars.jsonl'), specs)
                result = evaluate(history, specs, split)
                _save(folder, 'oos.json', {'source': source, **result})
                report['oos'] = 'REPORT_WRITTEN' if result['oos']['wide']['windows'] else 'NO_USABLE_WINDOWS'
            except InvalidData as exc:
                report['oos'] = 'BLOCKED_' + str(exc)
    _save(folder, 'manifest.json', report)
    return {'source': source, 'run': folder.name, 'symbols': len(specs['symbols']),
            'bars': sum(v['count'] for frames in report['series'].values() for v in frames.values()),
            'warnings': report['warnings'], 'oos': report['oos']}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--demo', action='store_true')
    mode.add_argument('--collect-readonly', action='store_true', help='Explicitly attach to the pinned terminal')
    parser.add_argument('--pilot-30d', action='store_true', help='With --demo only: 30 simulated days, split after 21')
    parser.add_argument('--suffix', default='c')
    parser.add_argument('--start')
    parser.add_argument('--end')
    parser.add_argument('--offset-hours', type=int)
    parser.add_argument('--assumptions', type=Path)
    parser.add_argument('--split')
    args = parser.parse_args(argv)
    try:
        summary = _run(args, ROOT)
    except InvalidData as exc:
        parser.error(str(exc))
    except Exception:
        parser.error('Collector stopped; check local inputs and read-only source. Ignore runs without manifest.')
    print(json.dumps(summary, allow_nan=False))
    if summary.get('oos') not in (None, 'NOT_REQUESTED', 'REPORT_WRITTEN'):
        return 2
    return 0


if __name__ == '__main__':
    logging.disable(logging.CRITICAL)  # Do not print raw terminal or account diagnostics.
    sys.exit(main())
