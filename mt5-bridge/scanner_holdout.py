"""Predeclared historical V1/V3 holdout. Local scanner_history exports only."""
import argparse
from bisect import bisect_left, bisect_right
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
from statistics import median, quantiles
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from market_analysis.quality import InvalidData, PERIODS, number, timestamp, utc
from market_analysis.scanner import UNIVERSE
from scanner_horizons import HOURS, MODELS, replay
from scanner_oos import load_history

DAY = 86400
BEGIN, START, END, SEEN = (int(timestamp(d + 'T00:00:00Z')) for d in
                           ('2026-04-17', '2026-05-01', '2026-11-01', '2026-11-20'))
NAMES = tuple(sorted(s + 'c' for s in UNIVERSE if s not in ('NZDCAD', 'NZDCHF', 'CADCHF')))
FEES = {'primary_25': 0.25, 'spread_only': 0, 'stress_100': 1}


def plan():
    if not BEGIN < START < END < SEEN:
        raise InvalidData('WINDOW_CONFLICT')
    protocol = {
        'scope': 'OFFLINE_HISTORICAL_HOLDOUT_NOT_PNL', 'models': MODELS, 'hours': HOURS,
        'input_start_utc': utc(BEGIN), 'score_start_utc': utc(START), 'end_exclusive_utc': utc(END),
        'seen_from_utc': utc(SEEN), 'offset_seconds': 0, 'symbols': NAMES, 'frames': list(PERIODS),
        'primary': 'extra_when_five_hold / 1h / primary_25 / mean_net_bp',
        'calibration': 'M15 closes strictly before score start; exclusive p95 spread ceiling',
        'fee_multiple_of_calibration_median': FEES,
        'calendar': 'UTC summer FX/metals weekend + metals H1 daily break; no holiday exceptions',
        'sampling': 'Top 1; independent cooldown by model/group/horizon; extras subset of wide',
    }
    root = Path(__file__).resolve().parent
    files = [root / f'scanner_{name}.py' for name in ('holdout', 'horizons', 'variants', 'oos')]
    files.extend(root / 'market_analysis' / f'{name}.py' for name in
                 ('quality', 'regime', 'scanner', 'profiles', 'setups'))
    digest = sha256(json.dumps(protocol, sort_keys=True).encode())
    for path in files:
        digest.update(path.name.encode())
        digest.update(sha256(path.read_text(encoding='utf-8').encode()).digest())
    return {**protocol, 'lock_sha256': digest.hexdigest()}


def calendar(symbol):
    """Only exact predeclared candle gaps. No observations used to infer closures."""
    result = {'H1': [], 'H4': []}
    if symbol[:6] in ('BTCUSD', 'ETHUSD'):
        return result
    metal = symbol[:6] in ('XAUUSD', 'XAGUSD')
    for day in range(BEGIN, END, DAY):
        weekday = datetime.fromtimestamp(day, timezone.utc).weekday()
        close = day + 21 * 3600
        if weekday == 4:
            result['H1'].append([utc(close), utc(close + 2 * DAY + int(metal) * 3600)])
            result['H4'].append([utc(day + DAY), utc(day + 2 * DAY + 20 * 3600)])
        elif metal and weekday < 4:
            result['H1'].append([utc(close), utc(close + 3600)])
    return result


def validate_manifest(manifest):
    if manifest['source'] != 'MT5_READONLY':
        raise InvalidData('HISTORICAL_EXPORT_REQUIRED')
    if manifest['start_utc'] != utc(BEGIN) or manifest['end_utc'] != utc(END):
        raise InvalidData('WRONG_HOLDOUT_WINDOW')
    if manifest['offset_seconds'] != 0:
        raise InvalidData('UTC_EXPORT_REQUIRED')
    if (set(manifest['series']) != set(NAMES) or
            set(manifest['requested']) - set(manifest['unavailable']) != set(NAMES)):
        raise InvalidData('HOLDOUT_UNIVERSE_MISMATCH')


def contracts(specs):
    if specs['suffix'] != 'c' or set(specs['symbols']) != set(NAMES):
        raise InvalidData('HOLDOUT_UNIVERSE_MISMATCH')
    symbols = {}
    for s, spec in specs['symbols'].items():
        item = {k: number(spec[k], positive=True) for k in ('point', 'trade_tick_size', 'volume_min')}
        # load_history requires complete specs; no replay until calibration has replaced both fields.
        symbols[s] = dict(item, max_volume=item['volume_min'], max_spread=0, fee_points=0,
                          closed_intervals=calendar(s))
    return {'suffix': 'c', 'symbols': symbols}


def coverage(history, manifest):
    """Fail on truncated exports; do not make a short common period look like six months."""
    audit = {}
    for s, frames in history.items():
        audit[s] = {}
        for tf, (times, _) in frames.items():
            period = PERIODS[tf]
            series = manifest['series'][s][tf]
            first, last = times[0] - period, times[-1]
            if first < BEGIN or last > END:
                raise InvalidData('BAR_OUTSIDE_HOLDOUT')
            if (series['count'], series['first_open'], series['last_close']) != (len(times), utc(first), utc(last)):
                raise InvalidData('MANIFEST_SERIES_MISMATCH')
            gap = max(first - BEGIN, END - last, max(b - a - period for a, b in zip(times, times[1:])))
            calibration = bisect_left(times, START)
            scored = len(times) - bisect_right(times, START)
            if (gap > 4 * DAY or calibration * period < (START - BEGIN) / 2
                    or scored * period < (END - START) / 2):
                raise InvalidData('INSUFFICIENT_HOLDOUT_COVERAGE')
            audit[s][tf] = {'calibration': calibration, 'evaluation': scored, 'max_gap_seconds': gap}
    return audit


def calibrate(history, config):
    medians = {}
    for s, frames in history.items():
        times, bars = frames['M15']
        spreads = [bars[t][1] for t in times[:bisect_left(times, START)]]
        medians[s] = median(spreads)
        config['symbols'][s]['max_spread'] = quantiles(spreads, n=100, method='exclusive')[94]
    return medians


def scenario(config, medians, factor):
    return {'suffix': config['suffix'], 'symbols': {
        s: dict(spec, fee_points=factor * medians[s]) for s, spec in config['symbols'].items()}}


def local_file(folder, name):
    path = folder / name
    if path.drive.startswith('\\\\') or path.resolve().drive.startswith('\\\\') or not path.is_file():
        raise InvalidData('LOCAL_EXPORT_REQUIRED')
    return path


def evaluate(folder, protocol, run):
    manifest = json.loads(local_file(folder, 'manifest.json').read_text(encoding='utf-8-sig'))
    validate_manifest(manifest)
    config = contracts(json.loads(local_file(folder, 'specs.json').read_text(encoding='utf-8-sig')))
    bars = local_file(folder, 'bars.jsonl')
    digest = sha256()

    def rows():
        with bars.open('rb') as stream:
            for line in stream:
                digest.update(line)
                if line.strip():
                    yield json.loads(line)

    history = load_history(rows(), config)
    audit = coverage(history, manifest)
    medians = calibrate(history, config)
    result = {'protocol': protocol, 'bars_sha256': digest.hexdigest(), 'coverage': audit,
              'calibration': {s: {k: v for k, v in spec.items() if k not in ('closed_intervals', 'fee_points')}
                              | {'median_spread': medians[s]} for s, spec in config['symbols'].items()},
              'status': 'CHECKED_NOT_SCORED'}
    if run:
        result['scenarios'] = {key: replay(history, scenario(config, medians, factor), START, END)
                               for key, factor in FEES.items()}
        result['status'] = 'REPLAYED_NOT_PNL'
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', type=Path, help='Validate a local export without scoring')
    mode.add_argument('--run', type=Path, help='Replay the frozen protocol on a local export')
    parser.add_argument('--lock', help='Pre-recorded protocol SHA256, required with --run')
    args = parser.parse_args(argv)
    try:
        protocol = plan()
        if args.run and args.lock != protocol['lock_sha256']:
            raise InvalidData('PROTOCOL_LOCK_REQUIRED_OR_CHANGED')
        if args.lock and not args.run:
            raise InvalidData('LOCK_REQUIRES_RUN')
        folder = args.check or args.run
        result = evaluate(folder, protocol, bool(args.run)) if folder else protocol
        print(json.dumps(result, indent=2, allow_nan=False))
    except InvalidData as exc:
        parser.error(str(exc))
    except (OSError, ValueError, KeyError, TypeError, ArithmeticError, AttributeError, RecursionError):
        parser.error('Invalid local holdout export')


if __name__ == '__main__':
    main()
