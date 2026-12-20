import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './forex-backtest-metrics.mjs';

test('mixed returns: counts, rates, netR, meanR, profit factor and drawdown', () => {
  const result = summarize([1, -0.5, 0, 2, -1.5]);
  assert.deepEqual(result, {
    count: 5,
    wins: 2,
    losses: 2,
    flat: 1,
    winRate: 0.4,
    netR: 1,
    meanR: 0.2,
    profitFactor: 1.5,
    maxDrawdownR: 1.5,
  });
});

test('drawdown is measured from an additive peak starting at 0', () => {
  // Equity: -1, 1, 0, -2 -> peaks 0, 1, 1, 1 -> drawdowns 1, 0, 1, 3.
  const result = summarize([-1, 2, -1, -2]);
  assert.equal(result.netR, -2);
  assert.equal(result.maxDrawdownR, 3);
});

test('empty returns: zero counts and sums, null rate/mean/profit factor', () => {
  assert.deepEqual(summarize([]), {
    count: 0,
    wins: 0,
    losses: 0,
    flat: 0,
    winRate: null,
    netR: 0,
    meanR: null,
    profitFactor: null,
    maxDrawdownR: 0,
  });
});

test('all wins: no losses means null profit factor and zero drawdown', () => {
  assert.deepEqual(summarize([1, 2]), {
    count: 2,
    wins: 2,
    losses: 0,
    flat: 0,
    winRate: 1,
    netR: 3,
    meanR: 1.5,
    profitFactor: null,
    maxDrawdownR: 0,
  });
});

test('all losses: profit factor 0 and drawdown equals total loss', () => {
  assert.deepEqual(summarize([-1, -2]), {
    count: 2,
    wins: 0,
    losses: 2,
    flat: 0,
    winRate: 0,
    netR: -3,
    meanR: -1.5,
    profitFactor: 0,
    maxDrawdownR: 3,
  });
});

test('all flat: zero win rate, null profit factor, zero drawdown', () => {
  assert.deepEqual(summarize([0, 0]), {
    count: 2,
    wins: 0,
    losses: 0,
    flat: 2,
    winRate: 0,
    netR: 0,
    meanR: 0,
    profitFactor: null,
    maxDrawdownR: 0,
  });
});

test('rejects non-array and non-number inputs', () => {
  for (const bad of [undefined, null, 5, '1,2', { length: 1, 0: 1 }]) {
    assert.throws(() => summarize(bad), TypeError);
  }
  for (const bad of ['1', null, undefined, true, {}, [], Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => summarize([1, bad]), (err) => err instanceof TypeError || err instanceof RangeError);
  }
});

test('rejects non-finite entries with RangeError', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => summarize([bad]), RangeError);
  }
});

test('rejects overflow in sums, equity and profit factor', () => {
  const max = Number.MAX_VALUE;
  assert.throws(() => summarize([max, max]), RangeError);
  assert.throws(() => summarize([-max, -max]), RangeError);
  assert.throws(() => summarize([max, max, -max, -max]), RangeError);
  assert.throws(() => summarize([1e308, -1e-308]), RangeError);
});

test('does not mutate the input array and returns an independent object', () => {
  const input = Object.freeze([1, -0.5, 0, 2, -1.5]);
  const snapshot = [...input];
  const result = summarize(input);
  assert.deepEqual(input, snapshot);
  assert.equal(result.count, snapshot.length);
  assert.notEqual(result, input);
  assert.ok(Object.getPrototypeOf(result) === Object.prototype);
});
