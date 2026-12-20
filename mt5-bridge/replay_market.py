"""One symbol, closed M15 bars oldest first. JSON setup_counts describe watches,
not executions or P&L. Step shorter than horizon produces overlapping observations."""
import argparse
import csv
import json
from pathlib import Path
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis import InvalidData, replay
from market_analysis.quality import Bar, FIELDS, timestamp


def read_csv(stream):
    reader = csv.DictReader(stream, strict=True)
    columns = reader.fieldnames or []
    if len(set(columns)) != len(columns) or not set(FIELDS).issubset(columns):
        raise InvalidData('INVALID_CSV_COLUMNS')
    rows = []
    for row in reader:
        try:
            if None in row or None in row.values():
                raise InvalidData('INVALID_ROW')
            opened = timestamp(row['time_utc'])
            if not opened.is_integer():
                raise InvalidData('INVALID_M15_TIME')
            prices = [float(row[key]) for key in ('open', 'high', 'low', 'close')]
            rows.append(Bar(int(opened), *prices, int(row['tick_volume'])))
        except (ValueError, OverflowError) as exc:
            raise InvalidData(f'INVALID_CSV_ROW at line {reader.line_num}') from exc
    return tuple(rows)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('csv_file', type=Path, help='UTF-8 CSV: ' + ','.join(FIELDS) + ' (ISO 8601 UTC open time)')
    parser.add_argument('--tick-size', type=float, required=True, help='Minimum price increment for this instrument')
    parser.add_argument('--history', type=int, default=64, help='Closed bars per observation (default 64)')
    parser.add_argument('--horizon', type=int, default=4, help='Bars until scoring the close (default 4)')
    parser.add_argument('--step', type=int, default=1, help='Distance between observations; use horizon to avoid overlapping targets')
    parser.add_argument('--checkpoints', action='store_true', help='Include each observation and subsequent outcome')
    args = parser.parse_args(argv)
    try:
        with args.csv_file.open(encoding='utf-8-sig', newline='') as stream:
            bars = read_csv(stream)
        report = replay(bars, tick_size=args.tick_size, history_bars=args.history,
                        horizon_bars=args.horizon, step_bars=args.step, include_checkpoints=args.checkpoints)
    except InvalidData as exc:
        parser.error(str(exc))
    except (OSError, UnicodeError, csv.Error):
        parser.error('Cannot read local UTF-8 CSV')
    print(json.dumps(report, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
