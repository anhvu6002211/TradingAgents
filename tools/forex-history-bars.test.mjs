// Contract tests for collectBars in tools/forex-history.mjs.
// Symbols are limited to the 8795 roster in tools/deepseek-profile.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { collectBars } from './forex-history.mjs';

const CUTOFF = Date.parse('2026-01-05T12:00:00Z');

function bar(overrides = {}) {
  return {
    symbol: 'EURUSDc',
    timeframe: 'H1',
    time_utc: '2026-01-05T11:00:00Z',
    open: 1.1,
    high: 1.101,
    low: 1.099,
    close: 1.1005,
    tick_volume: 100,
    spread_points: 5,
    ...overrides,
  };
}

function times(list) {
  return list.map(b => Date.parse(b.time_utc));
}

test('sorts bars ascending by UTC open time per timeframe', () => {
  const result = collectBars([
    bar({ time_utc: '2026-01-05T10:00:00Z' }),
    bar({ time_utc: '2026-01-05T08:00:00Z' }),
    bar({ time_utc: '2026-01-05T09:00:00Z' }),
    bar({ symbol: 'GBPUSDc', timeframe: 'M15', time_utc: '2026-01-05T11:45:00Z' }),
    bar({ symbol: 'GBPUSDc', timeframe: 'M15', time_utc: '2026-01-05T11:30:00Z' }),
  ], CUTOFF);
  assert.deepEqual(times(result.bars.H1), [
    Date.parse('2026-01-05T08:00:00Z'),
    Date.parse('2026-01-05T09:00:00Z'),
    Date.parse('2026-01-05T10:00:00Z'),
  ]);
  assert.deepEqual(times(result.bars.M15), [
    Date.parse('2026-01-05T11:30:00Z'),
    Date.parse('2026-01-05T11:45:00Z'),
  ]);
  assert.deepEqual(result.bars.H4, []);
  assert.equal(result.duplicates, 0);
});

test('collapses exact duplicates and counts them', () => {
  const b = bar({ time_utc: '2026-01-05T09:00:00Z' });
  const result = collectBars([b, { ...b }, { ...b }], CUTOFF);
  assert.equal(result.bars.H1.length, 1);
  assert.equal(result.duplicates, 2);
});

test('throws on conflicting duplicate at same symbol, timeframe and open time', () => {
  assert.throws(() => collectBars([
    bar({ time_utc: '2026-01-05T09:00:00Z', close: 1.1005 }),
    bar({ time_utc: '2026-01-05T09:00:00Z', close: 1.1008 }),
  ], CUTOFF), /CONFLICTING_BAR/);
});

test('throws on unsupported symbol', () => {
  assert.throws(() => collectBars([bar({ symbol: 'NOPE' })], CUTOFF));
  assert.throws(() => collectBars([bar({ symbol: 'EURUSD' })], CUTOFF));
});

test('throws on invalid OHLC', () => {
  assert.throws(() => collectBars([bar({ high: 1.099, low: 1.101 })], CUTOFF));
  assert.throws(() => collectBars([bar({ high: 1.0995, low: 1.099, close: 1.1005 })], CUTOFF));
  assert.throws(() => collectBars([bar({ open: Number.NaN })], CUTOFF));
  assert.throws(() => collectBars([bar({ close: null })], CUTOFF));
});

test('throws on invalid timeframe', () => {
  assert.throws(() => collectBars([bar({ timeframe: 'D1' })], CUTOFF));
  assert.throws(() => collectBars([bar({ timeframe: '' })], CUTOFF));
});

test('rejects a batch with a forming bar and keeps bars closed at cutoff', () => {
  for (const timeframe of ['M15','H1','H4']) {
    assert.throws(() => collectBars([bar({timeframe, time_utc:'2026-01-05T12:00:00Z'})], CUTOFF), /INVALID_BAR/);
  }
  const result = collectBars([
    bar({ timeframe: 'M15', time_utc: '2026-01-05T11:45:00Z' }),
    bar({ timeframe: 'H1', time_utc: '2026-01-05T11:00:00Z' }),
    bar({ timeframe: 'H4', time_utc: '2026-01-05T08:00:00Z' }),
  ], CUTOFF);
  assert.deepEqual(times(result.bars.M15), [Date.parse('2026-01-05T11:45:00Z')]);
  assert.deepEqual(times(result.bars.H1), [Date.parse('2026-01-05T11:00:00Z')]);
  assert.deepEqual(times(result.bars.H4), [Date.parse('2026-01-05T08:00:00Z')]);
});

test('accepts null spread_points', () => {
  const result = collectBars([bar({ spread_points: null })], CUTOFF);
  assert.equal(result.bars.H1.length, 1);
  assert.equal(result.bars.H1[0].spread_points, null);
});

test('accepts H4 bars aligned to the 4-hour broker grid on whole hours', () => {
  const result = collectBars([
    bar({ timeframe: 'H4', time_utc: '2026-01-05T00:00:00Z' }),
    bar({ timeframe: 'H4', time_utc: '2026-01-05T04:00:00Z' }),
    bar({ timeframe: 'H4', time_utc: '2026-01-05T08:00:00Z' }),
  ], CUTOFF);
  assert.deepEqual(times(result.bars.H4), [
    Date.parse('2026-01-05T00:00:00Z'),
    Date.parse('2026-01-05T04:00:00Z'),
    Date.parse('2026-01-05T08:00:00Z'),
  ]);
});

test('throws on misaligned H4 open times', () => {
  assert.throws(() => collectBars([bar({ timeframe: 'H4', time_utc: '2026-01-05T08:30:00Z' })], CUTOFF));
  // Broker H4 boundaries need not fall on multiples of four UTC hours.
  const offset = bar({ timeframe: 'H4', time_utc: '2026-01-05T07:00:00Z' });
  assert.equal(collectBars([offset], CUTOFF).bars.H4.length, 1);
  assert.throws(() => collectBars([offset, bar({ timeframe: 'H4', time_utc: '2026-01-05T08:00:00Z' })], CUTOFF), /OVERLAPPING_BARS/);
});
