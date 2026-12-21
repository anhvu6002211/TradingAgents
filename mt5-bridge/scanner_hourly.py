"""One read-only watchlist per closed H1, from supplied Desk state and snapshots only."""
from market_analysis.quality import InvalidData, timestamp, utc
from market_analysis.scanner import scan
from scanner_holdout import NAMES
from scanner_oos import LEGACY

FIVE = {s + 'c' for s in LEGACY}


def _full_hold(markets, close, cutoff):
    if not isinstance(markets, list) or not all(isinstance(m, dict) for m in markets):
        return False
    rows = [m for m in markets if m.get('symbol') in FIVE]
    if len(rows) != len(FIVE) or {m['symbol'] for m in rows} != FIVE:
        return False
    for m in rows:
        result = m.get('result')
        if (m.get('running') is not False or m.get('failed') is not False or m.get('watchOnly')
                or m.get('dataIssue') or m.get('feeIssue') or m.get('total') != 8 or m.get('completed') != 8
                or not isinstance(result, dict) or result.get('duplicate') is not False
                or result.get('displayStatus') != 'HOLD' or result.get('final') != 'HOLD'):
            return False
        if timestamp(m.get('analyzedH1Close')) != close or not close <= timestamp(result.get('at')) <= cutoff:
            return False
    return True


def hourly(batches):
    """Replay in observation time. No timer, terminal, AI calls or order interface."""
    previous = emitted = None
    for batch in batches:
        cutoff = timestamp(batch['cutoff_utc'])
        if previous is not None and cutoff <= previous:
            raise InvalidData('UNORDERED_REPLAY')
        previous = cutoff
        close = int(cutoff // 3600) * 3600
        if close == emitted or not _full_hold(batch.get('desk_markets'), close, cutoff):
            continue
        if batch.get('suffix') != 'c':
            raise InvalidData('INVALID_SUFFIX')
        extras = [m for m in batch['markets'] if m['snapshot']['symbol'] in NAMES
                  and m['snapshot']['symbol'] not in FIVE]
        if not extras:
            continue
        report = scan({'markets': extras, 'suffix': 'c', 'cutoff_utc': batch['cutoff_utc']})
        # Do not publish a stale candidate or backfill a missing H1 decision.
        valid = [r for r in report['rows'] if r.get('closed_utc', {}).get('H1') == utc(close)]
        if not valid or any(r['reason'] == 'WATCHLIST' and r not in valid for r in report['rows']):
            continue
        emitted = close
        yield {**report, 'pass': 'HOURLY_EXTRA', 'h1_close_utc': utc(close),
               'missing': sorted((set(NAMES) - FIVE).intersection(report['missing']))}
