import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeskEventFormatter } from './deepseek-profile.mjs';

const tickStale = seconds => `tick is ${seconds}s old (limit 30s)`;
const hold = (symbol, reasons) => ({ type: 'data-hold', symbol, reasons });

test('three symbols over 30 polls at 10s emit one line each and remind at 300000ms', () => {
  let now = 0;
  const fmt = createDeskEventFormatter(() => now);
  const symbols = ['EURUSDc', 'GBPUSDc', 'XAUUSDc'];
  const reasons = {
    EURUSDc: i => tickStale(135196 + i * 10),
    GBPUSDc: () => 'H1 data stale',
    XAUUSDc: () => 'tick not fresh',
  };
  const lines = [];
  for (let i = 0; i < 30; i++) {
    now = i * 10_000;
    for (const symbol of symbols) {
      const out = fmt(hold(symbol, [reasons[symbol](i)]));
      if (out !== null) lines.push(out);
    }
  }
  assert.deepEqual(lines, [
    'data-hold EURUSDc STALE_TICK',
    'data-hold GBPUSDc H1_STALE',
    'data-hold XAUUSDc STALE_TICK',
  ]);

  now = 299_999;
  assert.deepEqual(symbols.map(s => fmt(hold(s, [reasons[s](30)]))), [null, null, null]);

  now = 300_000;
  assert.deepEqual(symbols.map(s => fmt(hold(s, [reasons[s](30)]))), [
    'data-hold EURUSDc STALE_TICK',
    'data-hold GBPUSDc H1_STALE',
    'data-hold XAUUSDc STALE_TICK',
  ]);

  now = 310_000;
  assert.equal(fmt(hold('EURUSDc', [reasons.EURUSDc(31)])), null);
});

test('data-ok resets suppression immediately', () => {
  let now = 0;
  const fmt = createDeskEventFormatter(() => now);
  assert.equal(fmt(hold('EURUSDc', [tickStale(135196)])), 'data-hold EURUSDc STALE_TICK');
  now = 10_000;
  assert.equal(fmt(hold('EURUSDc', [tickStale(135206)])), null);
  now = 20_000;
  fmt({ type: 'data-ok', symbol: 'EURUSDc' });
  now = 30_000;
  assert.equal(fmt(hold('EURUSDc', [tickStale(135226)])), 'data-hold EURUSDc STALE_TICK');
  now = 40_000;
  assert.equal(fmt(hold('EURUSDc', [tickStale(135236)])), null);
});

test('a changed cause passes through and restarts suppression', () => {
  let now = 0;
  const fmt = createDeskEventFormatter(() => now);
  assert.equal(fmt(hold('GBPUSDc', ['H1 data stale'])), 'data-hold GBPUSDc H1_STALE');
  now = 10_000;
  assert.equal(fmt(hold('GBPUSDc', ['H1 data stale'])), null);
  now = 20_000;
  assert.equal(fmt(hold('GBPUSDc', [tickStale(30)])), 'data-hold GBPUSDc STALE_TICK');
  now = 30_000;
  assert.equal(fmt(hold('GBPUSDc', [tickStale(40)])), null);
  now = 40_000;
  assert.equal(fmt(hold('GBPUSDc', ['symbol not found'])), 'data-hold GBPUSDc SYMBOL_UNAVAILABLE');
  now = 50_000;
  assert.equal(fmt(hold('GBPUSDc', ['symbol not found'])), 'data-hold GBPUSDc SYMBOL_UNAVAILABLE');
});

test('errors are never suppressed', () => {
  let now = 0;
  const fmt = createDeskEventFormatter(() => now);
  for (let i = 0; i < 3; i++) {
    now = i * 10_000;
    assert.equal(fmt({ type: 'error', message: 'MT5 poll failed: timeout' }), 'error desk MT5_POLL_FAILED');
    assert.equal(fmt({ type: 'error', message: 'EURUSDc analysis timed out' }), 'error EURUSDc TIMEOUT');
  }
});

test('non-stale data-hold and other events are never suppressed', () => {
  let now = 0;
  const fmt = createDeskEventFormatter(() => now);
  for (let i = 0; i < 3; i++) {
    now = i * 10_000;
    assert.equal(fmt(hold('XAUUSDc', ['MT5 unavailable'])), 'data-hold XAUUSDc BRIDGE_UNAVAILABLE');
    assert.equal(fmt(hold('XAUUSDc', ['analysis interrupted'])), 'data-hold XAUUSDc INTERRUPTED');
    assert.equal(fmt(hold('XAUUSDc', ['tick not fresh', 'MT5 unavailable'])), 'data-hold XAUUSDc STALE_TICK,BRIDGE_UNAVAILABLE');
    assert.equal(fmt({ type: 'recovery', symbol: 'XAUUSDc', reason: 'fresh analysis' }), 'recovery XAUUSDc fresh analysis');
    assert.equal(fmt({ type: 'poll', symbol: 'XAUUSDc' }), null);
  }
  now = 100_000;
  assert.equal(fmt(hold('XAUUSDc', ['tick not fresh'])), 'data-hold XAUUSDc STALE_TICK');
  now = 110_000;
  assert.equal(fmt(hold('XAUUSDc', ['tick not fresh'])), null);
});
