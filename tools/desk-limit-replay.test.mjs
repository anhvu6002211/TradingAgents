// Synthetic offline tests only: no broker, terminal, model, network or real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  CURRENT_CAP_POINTS,
  replayDeskLimitDistances,
  wilderAtr14,
} from './desk-limit-replay.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, 'desk-limit-replay.mjs');
const STEP = 15 * 60 * 1000;
const START = Date.UTC(2026, 0, 5, 0, 0, 0);
const iso = index => new Date(START + index * STEP).toISOString().replace('.000Z', 'Z');

const POINTS = {
  GBPUSDc: 0.00001,
  XAUUSDc: 0.01,
};

function bar(symbol, index, { o, h, l, c, spread = 5, timeframe = 'M15', time_utc = iso(index) }) {
  return {
    symbol,
    timeframe,
    time_utc,
    open: o,
    high: h,
    low: l,
    close: c,
    spread_points: spread,
  };
}

function fixture(t, {
  manifest = { source: 'MT5_READONLY', start_utc: iso(0), end_utc: iso(100) },
  specs = { symbols: { GBPUSDc: { point: POINTS.GBPUSDc }, XAUUSDc: { point: POINTS.XAUUSDc } } },
  bars = [],
  barsText,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desk-limit-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'manifest.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  writeFileSync(join(dir, 'specs.json'),
    typeof specs === 'string' ? specs : JSON.stringify(specs));
  writeFileSync(join(dir, 'bars.jsonl'),
    barsText ?? bars.map(row => JSON.stringify(row)).join('\n') + (bars.length ? '\n' : ''));
  return dir;
}

// GBPUSDc: constant 60-point range gives ATR14 = 60 points; shadow cap is min(90, 3*30) = 90.
function gbpBase() {
  const rows = [];
  for (let i = 0; i < 16; i++) {
    rows.push(bar('GBPUSDc', i, { o: 1.1, h: 1.1003, l: 1.0997, c: 1.1, spread: 5 }));
  }
  // BUY touch: low 1.0996 + 5-point spread = 1.09965 <= prior low 1.0997.
  // SELL does not touch: future high 1.0999 < prior high 1.1003.
  for (let i = 16; i < 20; i++) {
    rows.push(bar('GBPUSDc', i, { o: 1.0998, h: 1.0999, l: 1.0996, c: 1.0997, spread: 5 }));
  }
  return rows;
}

test('Wilder ATR14 seeds with the mean of the first 14 true ranges', () => {
  const rows = Array.from({ length: 16 }, (_, i) => ({
    high: i === 15 ? 15 : 11,
    low: 9,
    close: 10,
  }));
  const atr = wilderAtr14(rows);
  assert.equal(atr[13], null);
  assert.equal(atr[14], 2);
  assert.ok(Math.abs(atr[15] - 32 / 14) < 1e-12);
  assert.deepEqual(wilderAtr14(rows.slice(0, 14)), new Array(14).fill(null));
});

test('compares old and shadow caps with close/ask quotes and approximate touches per symbol', t => {
  const dir = fixture(t, { bars: gbpBase() });
  const report = replayDeskLimitDistances(dir);
  assert.equal(report.source, 'MT5_READONLY');
  assert.deepEqual(report.policy.currentCapPoints, CURRENT_CAP_POINTS);
  assert.deepEqual(report.symbols.GBPUSDc, {
    point: POINTS.GBPUSDc,
    windows: 1,
    candidates: 2,
    old: { capPoints: 30, accepted: 1, touches: 0 },
    new: { accepted: 2, touches: 1 },
  });
  // BUY distance 35 points (rejected by old, accepted by shadow, touched);
  // SELL distance 30 points (accepted by both, not touched).
  assert.deepEqual(report.symbols.XAUUSDc, {
    point: POINTS.XAUUSDc,
    windows: 0,
    candidates: 0,
    old: { capPoints: 1000, accepted: 0, touches: 0 },
    new: { accepted: 0, touches: 0 },
  });
});

test('shadow cap can be tighter than current when 1.5xATR14 is small', t => {
  const rows = [];
  for (let i = 0; i < 15; i++) {
    rows.push(bar('GBPUSDc', i, { o: 1.10005, h: 1.10010, l: 1.10000, c: 1.10005, spread: 5 }));
  }
  // Prior high 1.10010; signal close 1.09990 gives SELL distance 20 points.
  // The BUY level is above Ask, so cannot be a resting BUY. ATR14 is 10 points, shadow cap 15.
  rows.push(bar('GBPUSDc', 15, { o: 1.09995, h: 1.10000, l: 1.09985, c: 1.09990, spread: 5 }));
  for (let i = 16; i < 20; i++) {
    rows.push(bar('GBPUSDc', i, { o: 1.09990, h: 1.09992, l: 1.09985, c: 1.09990, spread: 5 }));
  }
  const report = replayDeskLimitDistances(fixture(t, { bars: rows }));
  assert.equal(report.symbols.GBPUSDc.candidates, 1);
  assert.deepEqual(report.symbols.GBPUSDc.old, { capPoints: 30, accepted: 1, touches: 0 });
  assert.deepEqual(report.symbols.GBPUSDc.new, { accepted: 0, touches: 0 });
});

test('shadow cap is capped at 3x the current cap for XAUUSDc', t => {
  const rows = [];
  for (let i = 0; i < 16; i++) {
    rows.push(bar('XAUUSDc', i, { o: 2000, h: 2031, l: 1980, c: 2000, spread: 100 }));
  }
  // ATR14 = 5100 points, so uncapped 1.5xATR14 would be 7650 points;
  // the shadow cap is 3 * 1000 = 3000 points. BUY distance is 2100, SELL is 3100.
  for (let i = 16; i < 20; i++) {
    rows.push(bar('XAUUSDc', i, { o: 2000, h: 2000.5, l: 1999.5, c: 2000, spread: 100 }));
  }
  const report = replayDeskLimitDistances(fixture(t, { bars: rows }));
  assert.deepEqual(report.symbols.XAUUSDc.old, { capPoints: 1000, accepted: 0, touches: 0 });
  assert.deepEqual(report.symbols.XAUUSDc.new, { accepted: 1, touches: 0 });
});

test('only next four bars count for touch and future bars do not affect acceptance', t => {
  const rows = gbpBase();
  // Bar 16 is far below the entries, so the candidate at bar 16 is rejected.
  rows[16] = bar('GBPUSDc', 16, { o: 1.0998, h: 1.1000, l: 1.0945, c: 1.0950, spread: 5 });
  for (let i = 17; i < 20; i++) {
    rows[i] = bar('GBPUSDc', i, { o: 1.0950, h: 1.0952, l: 1.0948, c: 1.0950, spread: 5 });
  }
  // Fifth future bar would touch SELL at 1.1003, but must not be counted.
  rows.push(bar('GBPUSDc', 20, { o: 1.0950, h: 1.1005, l: 1.0940, c: 1.1000, spread: 5 }));
  const report = replayDeskLimitDistances(fixture(t, { bars: rows }));
  assert.equal(report.symbols.GBPUSDc.windows, 2);
  assert.deepEqual(report.symbols.GBPUSDc.old, { capPoints: 30, accepted: 1, touches: 0 });
  assert.deepEqual(report.symbols.GBPUSDc.new, { accepted: 2, touches: 1 });
});

test('gaps break contiguous windows', t => {
  const rows = gbpBase().map((row, index) => index < 11
    ? row
    : { ...row, time_utc: iso(index + 1) });
  const report = replayDeskLimitDistances(fixture(t, { bars: rows }));
  assert.equal(report.symbols.GBPUSDc.windows, 0);
  assert.deepEqual(report.symbols.GBPUSDc.old, { capPoints: 30, accepted: 0, touches: 0 });
  assert.deepEqual(report.symbols.GBPUSDc.new, { accepted: 0, touches: 0 });
});

test('ignores non-M15 and unsupported symbols while filtering supported symbol bars', t => {
  const rows = gbpBase();
  rows.push(bar('EURUSDc', 3, { o: 1.1, h: 1.11, l: 1.09, c: 1.1, spread: 5 }));
  rows.push(bar('GBPUSDc', 3, { o: 1.1, h: 1.1003, l: 1.0997, c: 1.1, spread: 5, timeframe: 'H1' }));
  const report = replayDeskLimitDistances(fixture(t, { bars: rows }));
  assert.deepEqual(report.symbols.GBPUSDc, {
    point: POINTS.GBPUSDc,
    windows: 1,
    candidates: 2,
    old: { capPoints: 30, accepted: 1, touches: 0 },
    new: { accepted: 2, touches: 1 },
  });
});

test('requires MT5_READONLY source and valid specs points', t => {
  for (const source of ['SIMULATED', 'DESK', undefined]) {
    const dir = fixture(t, { manifest: { source, start_utc: iso(0), end_utc: iso(100) } });
    assert.throws(() => replayDeskLimitDistances(dir), /MANIFEST_SOURCE_NOT_MT5_READONLY/);
  }
  const missingPoint = fixture(t, {
    specs: { symbols: { GBPUSDc: { point: POINTS.GBPUSDc }, XAUUSDc: {} } },
  });
  assert.throws(() => replayDeskLimitDistances(missingPoint), /INVALID_SYMBOL_POINT/);
  const badPoint = fixture(t, {
    specs: { symbols: { GBPUSDc: { point: 0 }, XAUUSDc: { point: POINTS.XAUUSDc } } },
  });
  assert.throws(() => replayDeskLimitDistances(badPoint), /INVALID_SYMBOL_POINT/);
});

test('rejects invalid bars, duplicates, misaligned times and bars outside the window', t => {
  const invalidOhlc = fixture(t, {
    bars: gbpBase().map((row, index) => index === 5 ? { ...row, high: 1.0990 } : row),
  });
  assert.throws(() => replayDeskLimitDistances(invalidOhlc), /INVALID_BAR_OHLC/);

  const duplicate = fixture(t, { bars: [...gbpBase(), gbpBase()[5]] });
  assert.throws(() => replayDeskLimitDistances(duplicate), /DUPLICATE_BAR/);

  const misaligned = fixture(t, {
    bars: gbpBase().map((row, index) => index === 2
      ? { ...row, time_utc: new Date(START + index * STEP + 60000).toISOString() }
      : row),
  });
  assert.throws(() => replayDeskLimitDistances(misaligned), /INVALID_BAR_TIME/);

  const outside = fixture(t, {
    manifest: { source: 'MT5_READONLY', start_utc: iso(0), end_utc: iso(19) },
    bars: gbpBase(),
  });
  assert.throws(() => replayDeskLimitDistances(outside), /BAR_OUTSIDE_CLOSED_WINDOW/);
});

test('CLI takes one directory and rejects invalid input', t => {
  const dir = fixture(t, { bars: gbpBase() });
  const ok = spawnSync(process.execPath, [TOOL, dir], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), replayDeskLimitDistances(dir));

  const badSource = fixture(t, { manifest: { source: 'SIMULATED' } });
  const failed = spawnSync(process.execPath, [TOOL, badSource], { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Provide one scanner-history directory/);

  const noArgs = spawnSync(process.execPath, [TOOL], { encoding: 'utf8' });
  assert.equal(noArgs.status, 1);
});

test('the replay module imports node builtins only and writes nothing', () => {
  const source = readFileSync(TOOL, 'utf8');
  const imports = [...source.matchAll(/^\s*import\s+.*?\s+from\s+['"]([^'"]+)['"];?/gm)].map(m => m[1]);
  assert.ok(imports.length > 0);
  assert.ok(imports.every(name => name.startsWith('node:')), imports.join(', '));
  assert.doesNotMatch(source, /\bwriteFile|\bmkdir|\brmSync|\bfetch\s*\(|\bimport\s*\(/);
});
