"""Market Scanner — offline snapshots or automatic replay, never live trading."""
import argparse
import json
from pathlib import Path
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis.quality import InvalidData
from market_analysis.scanner import replay_schedule, scan
from scanner_demo import demo, demo_stream

NOTES = {
    'WATCHLIST': 'Theo dõi, không đặt lệnh', 'OUTSIDE_TOP_5': 'Ngoài 5 mã đầu',
    'TOP_3_FULL': 'Đã đủ 3 mã', 'CORRELATED': 'Trùng biến động với',
    'UNKNOWN_CORRELATION': 'Chưa đo được tương quan với',
    'LOW_NET_RR': 'Chờ R/R ước tính sau phí ≥ 1,5', 'LOW_SCORE': 'Chờ đủ 70 điểm',
    'WAIT_SETUP': 'Chờ phá vỡ, hồi hoặc kiểm tra lại', 'WAIT_ALIGNMENT': 'Chờ H4/H1/M15 đồng hướng',
    'WAIT_MOMENTUM': 'Chờ động lượng M15 cùng hướng', 'MIN_VOLUME': 'Lot tối thiểu vượt trần mô phỏng',
    'SPREAD_LIMIT': 'Chờ spread thu hẹp', 'MISSING_COST': 'Thiếu phí khứ hồi',
    'INVALID_TICK_TIME': 'Cần báo giá mới', 'SESSION_CLOSED_OR_UNKNOWN': 'Chờ xác nhận mở phiên',
    'STALE_OR_FUTURE_SNAPSHOT': 'Cần bản chụp đúng thời điểm', 'DUPLICATE': 'Trùng mã trong dữ liệu',
    'PRICE_MOVED': 'Giá lệch quá 1 ATR, chờ M15', 'UPSTREAM_HOLD': 'Nguồn dữ liệu yêu cầu HOLD',
}


def table(report):
    names = ', '.join(report['shortlist']) or 'HOLD'
    kind = 'Ưu tiên' if report.get('pass') == 'PRIORITY' else 'Quét rộng'
    lines = [f"{report['cutoff_utc']}  {kind}  |  {names}"]
    if report.get('new_m15_close'):
        confirmed = ', '.join(report['confirmed_watch']) or 'HOLD'
        lines.append(f"M15 đóng {report['new_m15_close']} · Xác nhận theo dõi: {confirmed}")
    if report.get('pass') == 'PRIORITY':
        return '\n'.join(lines)
    values = [f"{c} {s['bps']:+.1f}" if s['pairs'] else f'{c} —' for c, s in report['strength'].items()]
    lines += ['Sức mạnh 4 nến H1 (bp)  |  ' + '  '.join(values),
              '  #  Mã              Điểm   R/R   Mẫu M15           Lý do / điều kiện chờ']
    for r in report['rows']:
        rr = f"{r['net_rr']:.2f}" if 'net_rr' in r else '—'
        note = NOTES.get(r['reason'], 'Kiểm tra dữ liệu: ' + r['reason'])
        if 'peer' in r:
            note += ' ' + r['peer']
        lines.append(f"{r.get('rank', '—'):>3}  {r['symbol']:<14} {r['score'] if r['score'] is not None else '—':>5}"
                     f" {rr:>6}   {r.get('setup') or '—':<17} {note}")
        if r['reason'] == 'WATCHLIST':
            p = r['points']
            lines.append(f"     Đồng hướng {p['alignment']} · mẫu {p['setup']} · hiệu suất {p['efficiency']} · "
                         f"động lượng {p['momentum']} · R/R {p['net_rr']} · sức mạnh {p['strength']}")
    if report['missing']:
        lines.append('Không có dữ liệu: ' + ', '.join(report['missing']))
    return '\n'.join(lines)


def _reports(args):
    if not args.input:
        if args.auto:
            yield from replay_schedule(demo_stream())
        else:
            yield scan(demo())
        return
    if args.input.drive.startswith('\\\\') or not args.input.is_file():
        raise InvalidData('LOCAL_FILE_REQUIRED')
    with args.input.open(encoding='utf-8-sig') as stream:
        if args.hourly:
            from scanner_hourly import hourly
            yield from hourly(json.loads(line) for line in stream if line.strip())
        elif args.auto:
            yield from replay_schedule(json.loads(line) for line in stream if line.strip())
        else:
            yield scan(json.load(stream))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--auto', action='store_true', help='Replay consecutive batches on data time')
    mode.add_argument('--hourly', action='store_true', help='Offline JSONL only: one watchlist per H1 after five completed HOLD results')
    parser.add_argument('--input', type=Path, help='Local UTF-8 JSON batch, or JSONL with --auto')
    parser.add_argument('--json', action='store_true', help='One JSON report per observation')
    args = parser.parse_args(argv)
    if args.hourly and not args.input:
        parser.error('HOURLY_REQUIRES_LOCAL_INPUT')
    source = 'REPLAY' if args.input else 'SIMULATED'
    if not args.json:
        print(f'OFFLINE · {source} | Điểm /100 không phải xác suất thắng. R/R chỉ là ước tính.')
    try:
        count = 0
        for report in _reports(args):
            count += 1
            print(json.dumps({'source': source, **report}, allow_nan=False) if args.json else table(report))
        if not count:
            raise InvalidData('EMPTY_REPLAY')
    except InvalidData as exc:
        parser.error(str(exc))
    except (OSError, ValueError, RecursionError, OverflowError):
        parser.error('Cannot read local UTF-8 scanner data')


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
