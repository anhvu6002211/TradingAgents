// Offline research only: no Desk, broker, model, terminal, network or order imports.
// Input is one scanner-history directory: manifest.json, specs.json, bars.jsonl.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SUPPORTED_SYMBOLS = ['GBPUSDc', 'XAUUSDc'];
export const TIMEFRAME = 'M15';
export const CURRENT_CAP_POINTS = { GBPUSDc: 30, XAUUSDc: 1000 };

const PERIOD_MS = 15 * 60 * 1000;
const STRUCTURE_BARS = 12;
const ATR_PERIOD = 14;
const ATR_LOOKBACK_BARS = 15; // 14 true ranges need one prior close
const HORIZON_BARS = 4;
const POINT_EPSILON = 1e-9;

function parseUtc(value) {
  if (typeof value !== 'string') throw Error('INVALID_UTC_TIME');
  const match = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.exec(value);
  if (!match) throw Error('INVALID_UTC_TIME');
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw Error('INVALID_UTC_TIME');
  const iso = new Date(time).toISOString();
  if (value !== iso && value !== iso.replace(/\.000Z$/, 'Z')) throw Error('INVALID_UTC_TIME');
  return time;
}

function readJson(dir, name, code) {
  let text;
  try {
    text = readFileSync(join(dir, name), 'utf8');
  } catch {
    throw Error(code);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw Error(code);
  }
}

function manifestRange(manifest) {
  if (manifest?.source !== 'MT5_READONLY') throw Error('MANIFEST_SOURCE_NOT_MT5_READONLY');
  const hasStart = manifest.start_utc !== undefined;
  const hasEnd = manifest.end_utc !== undefined;
  if (!hasStart && !hasEnd) return null;
  if (!hasStart || !hasEnd) throw Error('INVALID_MANIFEST_WINDOW');
  let start, end;
  try {
    start = parseUtc(manifest.start_utc);
    end = parseUtc(manifest.end_utc);
  } catch {
    throw Error('INVALID_MANIFEST_WINDOW');
  }
  if (!(end > start)) throw Error('INVALID_MANIFEST_WINDOW');
  return { start, end };
}

function readPoints(dir) {
  const specs = readJson(dir, 'specs.json', 'INVALID_SPECS');
  if (!specs || typeof specs !== 'object' || Array.isArray(specs) ||
      !specs.symbols || typeof specs.symbols !== 'object' || Array.isArray(specs.symbols))
    throw Error('INVALID_SPECS');
  const points = {};
  for (const symbol of SUPPORTED_SYMBOLS) {
    const point = specs.symbols[symbol]?.point;
    if (!Number.isFinite(point) || point <= 0) throw Error('INVALID_SYMBOL_POINT');
    points[symbol] = point;
  }
  return points;
}

function parseBar(row, range) {
  const time = parseUtc(row.time_utc);
  if (time % PERIOD_MS) throw Error('INVALID_BAR_TIME');
  if (range && (time < range.start || time + PERIOD_MS > range.end))
    throw Error('BAR_OUTSIDE_CLOSED_WINDOW');
  const { open, high, low, close, spread_points: spread } = row;
  if (![open, high, low, close].every(v => Number.isFinite(v) && v > 0) ||
      high < Math.max(open, close) || low > Math.min(open, close))
    throw Error('INVALID_BAR_OHLC');
  if (!Number.isFinite(spread) || spread < 0) throw Error('INVALID_BAR_SPREAD');
  return { time, open, high, low, close, spread_points: spread };
}

function readBars(dir, range) {
  let text;
  try {
    text = readFileSync(join(dir, 'bars.jsonl'), 'utf8');
  } catch {
    throw Error('INVALID_BARS');
  }
  const bySymbol = Object.fromEntries(SUPPORTED_SYMBOLS.map(symbol => [symbol, []]));
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw Error('INVALID_BAR_JSON');
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('INVALID_BAR');
    if (!SUPPORTED_SYMBOLS.includes(row.symbol) || row.timeframe !== TIMEFRAME) continue;
    bySymbol[row.symbol].push(parseBar(row, range));
  }
  for (const symbol of SUPPORTED_SYMBOLS) {
    const bars = bySymbol[symbol];
    bars.sort((a, b) => a.time - b.time);
    for (let i = 1; i < bars.length; i++) {
      if (bars[i].time === bars[i - 1].time) throw Error('DUPLICATE_BAR');
    }
  }
  return bySymbol;
}

function trueRange(previous, bar) {
  return Math.max(
    bar.high - bar.low,
    Math.abs(bar.high - previous.close),
    Math.abs(bar.low - previous.close),
  );
}

// Wilder ATR(14), seeded with the mean of the first 14 true ranges.
export function wilderAtr14(bars) {
  const atr = new Array(bars.length).fill(null);
  if (bars.length <= ATR_PERIOD) return atr;
  let level = 0;
  for (let i = 1; i <= ATR_PERIOD; i++) level += trueRange(bars[i - 1], bars[i]);
  level /= ATR_PERIOD;
  atr[ATR_PERIOD] = level;
  for (let i = ATR_PERIOD + 1; i < bars.length; i++) {
    level = (level * (ATR_PERIOD - 1) + trueRange(bars[i - 1], bars[i])) / ATR_PERIOD;
    atr[i] = level;
  }
  return atr;
}

function segments(bars) {
  const result = [];
  let current = [];
  for (const bar of bars) {
    if (!current.length || bar.time - current[current.length - 1].time === PERIOD_MS) current.push(bar);
    else {
      if (current.length) result.push(current);
      current = [bar];
    }
  }
  if (current.length) result.push(current);
  return result;
}

function acceptsDistance(distancePoints, capPoints) {
  return distancePoints <= capPoints + POINT_EPSILON * Math.max(1, Math.abs(capPoints));
}

function priceTolerance(price) {
  return 1e-12 * Math.max(1, Math.abs(price));
}

function countSide({ entry, quote, touched, point, oldCap, shadowCap, oldStats, newStats }) {
  const distancePoints = Math.abs(entry - quote) / point;
  if (acceptsDistance(distancePoints, oldCap)) {
    oldStats.accepted++;
    if (touched) oldStats.touches++;
  }
  if (acceptsDistance(distancePoints, shadowCap)) {
    newStats.accepted++;
    if (touched) newStats.touches++;
  }
}

function aggregateSymbol(symbol, point, bars) {
  const oldCap = CURRENT_CAP_POINTS[symbol];
  const stats = {
    point,
    windows: 0,
    candidates: 0,
    old: { capPoints: oldCap, accepted: 0, touches: 0 },
    new: { accepted: 0, touches: 0 },
  };
  for (const segment of segments(bars)) {
    if (segment.length < ATR_LOOKBACK_BARS + 1 + HORIZON_BARS) continue;
    const atr = wilderAtr14(segment);
    for (let i = ATR_LOOKBACK_BARS; i <= segment.length - 1 - HORIZON_BARS; i++) {
      const atrPrice = atr[i - 1];
      if (!Number.isFinite(atrPrice) || atrPrice < 0) continue;
      const prior12 = segment.slice(i - STRUCTURE_BARS, i);
      if (prior12.length !== STRUCTURE_BARS) continue;
      const future = segment.slice(i + 1, i + 1 + HORIZON_BARS);
      if (future.length !== HORIZON_BARS) continue;

      const signal = segment[i];
      const buyEntry = Math.min(...prior12.map(bar => bar.low));
      const sellEntry = Math.max(...prior12.map(bar => bar.high));
      const bid = signal.close;
      const ask = signal.close + signal.spread_points * point;
      const shadowCap = Math.min(1.5 * (atrPrice / point), 3 * oldCap);

      // Future bars are used only for the approximate touch observation.
      const buyTouched = future.some(bar =>
        bar.low + bar.spread_points * point <= buyEntry + priceTolerance(buyEntry));
      const sellTouched = future.some(bar =>
        bar.high >= sellEntry - priceTolerance(sellEntry));

      // An already-crossed or equal level is not an admissible resting LIMIT.
      if (ask - buyEntry > priceTolerance(ask)) {
        countSide({ entry: buyEntry, quote: ask, touched: buyTouched, point, oldCap, shadowCap,
          oldStats: stats.old, newStats: stats.new });
        stats.candidates++;
      }
      if (sellEntry - bid > priceTolerance(bid)) {
        countSide({ entry: sellEntry, quote: bid, touched: sellTouched, point, oldCap, shadowCap,
          oldStats: stats.old, newStats: stats.new });
        stats.candidates++;
      }
      stats.windows++;
    }
  }
  return stats;
}

export function replayDeskLimitDistances(dir) {
  if (typeof dir !== 'string' || !dir) throw Error('INVALID_DIRECTORY');
  const manifest = readJson(dir, 'manifest.json', 'INVALID_MANIFEST');
  const range = manifestRange(manifest);
  const points = readPoints(dir);
  const bars = readBars(dir, range);
  const symbols = {};
  for (const symbol of SUPPORTED_SYMBOLS) {
    symbols[symbol] = aggregateSymbol(symbol, points[symbol], bars[symbol]);
  }
  return {
    source: manifest.source,
    policy: {
      timeframe: TIMEFRAME,
      symbols: SUPPORTED_SYMBOLS,
      currentCapPoints: { ...CURRENT_CAP_POINTS },
      shadowCapPoints: 'min(1.5 * ATR14, 3 * current cap)',
      horizonBars: HORIZON_BARS,
      touchApproximation: { BUY: 'low + spread', SELL: 'high' },
    },
    symbols,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error('DIR_REQUIRED');
    const result = replayDeskLimitDistances(process.argv[2]);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error('Offline replay failed. Provide one scanner-history directory: desk-limit-replay.mjs <dir>');
    process.exitCode = 1;
  }
}
