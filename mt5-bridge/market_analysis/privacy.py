"""Offline projection of a built market context. No terminal, file or network access."""
from json import dumps
import math
import re

from .quality import InvalidData, PERIODS, number, timestamp, utc
from .regime import alignment

SCHEMA_VERSION = 1
MAX_BYTES = 2048
MAX_AGE = 30
DAY = 86400
M15 = PERIODS['M15']
REGIMES = frozenset({'TRENDING_UP', 'TRENDING_DOWN', 'RANGING', 'VOLATILE', 'UNCLEAR'})


def _unavailable(reason):
    return {'schema_version': SCHEMA_VERSION, 'status': 'UNAVAILABLE', 'reason': reason}


def _profile(profile, *, end, start=None):
    """Keep incomplete sessions explicit; never substitute prices for missing volume."""
    if not isinstance(profile, dict) or type(profile.get('status')) is not str:
        raise InvalidData('INVALID_PROFILE')
    status = profile['status']
    if status == 'UNAVAILABLE':
        return {'status': 'UNAVAILABLE'}
    bars = profile.get('bars')
    if (type(bars) is not int or not 1 <= bars <= 2000
            or type(profile.get('start_utc')) is not str or type(profile.get('end_utc')) is not str):
        raise InvalidData('INVALID_PROFILE')
    first = timestamp(profile['start_utc'])
    if timestamp(profile['end_utc']) != end or first != end - bars * M15:
        raise InvalidData('INVALID_WINDOW')
    if start is not None and first != start:
        raise InvalidData('INVALID_WINDOW')
    volume = profile['tick_volume_profile']
    if not isinstance(volume, dict) or type(volume.get('status')) is not str:
        raise InvalidData('INVALID_PROFILE')
    if status == 'PARTIAL' and volume['status'] == 'UNAVAILABLE':
        return {'status': 'PARTIAL', 'tick_volume_profile': {'status': 'UNAVAILABLE'}}
    if status != 'OK' or volume['status'] != 'OK':
        raise InvalidData('INVALID_PROFILE')
    prices = {key: number(volume[key]) for key in ('poc', 'val', 'vah')}
    if not prices['val'] <= prices['poc'] <= prices['vah']:
        raise InvalidData('INVALID_PROFILE')
    return {'status': 'OK', 'tick_volume_profile': {'status': 'OK', **prices}}


def _project(context, cutoff):
    if context.get('status') == 'HOLD' or context.get('analysis_allowed') is False or context.get('hold_reasons'):
        return _unavailable('HOLD')
    if (context.get('status', 'OK') != 'OK' or context.get('analysis_allowed', True) is not True
            or type(context['schema_version']) is not int or context['schema_version'] != SCHEMA_VERSION):
        raise InvalidData('INVALID_SCHEMA')
    as_of = timestamp(context['as_of_utc'])
    tick = timestamp(context['quote']['time_utc'])
    if not cutoff - MAX_AGE <= tick <= as_of <= cutoff:
        return _unavailable('STALE')

    end = int(as_of // M15) * M15
    day = end // DAY * DAY
    sessions = context['sessions']

    symbol = context['symbol']
    if (type(symbol) is not str or not re.fullmatch(r'[A-Za-z0-9._#-]{3,32}', symbol)
            or not re.search(r'[A-Za-z]', symbol) or re.search(r'[0-9]{6,}', symbol)):
        raise InvalidData('INVALID_SYMBOL')
    if type(context['source']) is not str or not context['source'].strip():
        raise InvalidData('INVALID_SOURCE')
    quality = context['quality']
    if (quality['closed_candles_only'] is not True or quality['real_order_flow_available'] is not False
            or quality['volume_type'] != 'broker_tick_volume'):
        raise InvalidData('INVALID_QUALITY')

    gaps, frames = {}, {}
    gap_details = {}
    for tf, period in PERIODS.items():
        gap = quality['gaps'][tf]
        if type(gap) is not int or not 0 <= gap < 2000:
            raise InvalidData('INVALID_GAPS')
        gaps[tf] = gap
        raw_details = quality.get('gap_details', {}).get(tf, [])
        if not isinstance(raw_details, list):
            raise InvalidData('INVALID_GAPS')
        gap_details[tf] = [
            {'kind': d['kind'], 'missing': d['missing'], 'from_utc': d['from_utc'], 'to_utc': d['to_utc']}
            for d in raw_details[:32]
            if isinstance(d, dict) and d.get('kind') in {'MISSING_BARS', 'WEEKEND_GAP', 'SESSION_BREAK'}
            and type(d.get('missing')) is int and 0 <= d['missing'] < 2000
            and all(isinstance(d.get(k), str) for k in ('from_utc', 'to_utc'))
        ]
        frame = context['regime'][tf]
        state = frame['regime']
        if type(state) is not str or state not in REGIMES:
            raise InvalidData('INVALID_REGIME')
        closed = timestamp(frame['as_of_utc'])
        if closed > as_of or cutoff - closed > period + 180:
            return _unavailable('STALE')
        frames[tf] = {'regime': state, 'as_of_utc': utc(closed)}
    combined = alignment(frames)
    if context['regime']['alignment'] != combined:
        raise InvalidData('INVALID_ALIGNMENT')

    # Construct every container afresh. Never copy free text, custom session names or raw timestamps.
    return {
        'schema_version': SCHEMA_VERSION, 'status': 'OK', 'symbol': symbol,
        'source': 'market_analysis', 'as_of_utc': utc(as_of),
        'quality': {'closed_candles_only': True, 'volume_type': 'broker_tick_volume',
                    'real_order_flow_available': False, 'gaps': gaps, 'gap_details': gap_details},
        'regime': {**frames, 'alignment': combined},
        'm15_profile': _profile(context['m15_profile'], end=end),
        'sessions': {
            'previous_utc_day': _profile(sessions['previous_utc_day'], start=day - DAY, end=day),
            'current_utc_day': _profile(sessions['current_utc_day'], start=day, end=end),
        },
    }


def compact_market_context(context: dict, *, cutoff: float) -> dict:
    """Project a build() result at Unix time cutoff. Invalid evidence returns only a fixed reason.

    No snapshot wrapper is accepted. An incomplete UTC session stays unavailable independently.
    MAX_BYTES applies to compact UTF-8 JSON, not a pretty-printed representation.
    """
    if type(cutoff) not in (int, float) or not 0 < cutoff < 253402300800 or not math.isfinite(cutoff):
        raise InvalidData('INVALID_CUTOFF')
    try:
        out = _project(context, cutoff)
        if len(dumps(out, separators=(',', ':'), allow_nan=False).encode('utf-8')) > MAX_BYTES:
            return _unavailable('OVERSIZE')
        return out
    except (KeyError, TypeError, ValueError, AttributeError, ArithmeticError, OSError):
        return _unavailable('MALFORMED')
