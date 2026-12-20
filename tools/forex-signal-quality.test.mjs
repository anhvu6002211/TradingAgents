import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatedNetR, signalQuality } from '../dist/forex/signal-quality.js';
import { contextFixture, snapshotFixture, ready, sized, sizeArgs } from './forex-context-fixture.mjs';

const now = Date.UTC(2026, 0, 5, 12, 14, 59);
const buy = { ...ready('SIM'), take_profit: [15, 12] };
const sell = { ...ready('SIM', 'SELL', 10, 11), take_profit: [5, 8] };
function proof(p) {
  return { ...sized(sizeArgs(p), now), loss_per_lot: 125, buffer_points: 25, stop_distance_points: 100,
    stressed_stop_price: p.decision === 'BUY' ? 8.75 : 11.25,
    account_currency: 'USC', config: { costs_per_lot: 5, costs_currency: 'USC' } };
}

for (const p of [buy, sell]) {
  test(`${p.decision}: nearest TP, one spread/slippage buffer per outcome and round-trip fees`, () => {
    const r = proof(p);
    assert.equal(estimatedNetR(p, r, now), (200 - 25 - 5) / (125 + 5));
    r.config.costs_per_lot = 0;
    assert.equal(estimatedNetR(p, r, now), 175 / 125);
    r.config.costs_per_lot = 180;
    assert.equal(estimatedNetR(p, r, now), -5 / 305);
  });
  test(`${p.decision}: trend alignment and rejection are independent`, () => {
    const c = contextFixture('SIM', now);
    const snap = snapshotFixture('SIM', now);
    for (const tf of ['H4', 'H1', 'M15']) c.regime[tf].regime = p === buy ? 'TRENDING_UP' : 'TRENDING_DOWN';
    const frame = snap.timeframes.M15;
    const end = Date.parse(frame.quality.last_closed_close_utc);
    frame.columns = ['time_utc','open','high','low','close','tick_volume','spread_points'];
    frame.rows = Array.from({length:22}, (_, i) => [new Date(end - (22-i)*900000).toISOString(), 10, 11, 9, 10, 5, null]);
    frame.rows[21][p === buy ? 2 : 3] = p === buy ? 12 : 8;
    const q = signalQuality(c, snap, p, proof(p), now);
    assert.equal(q.trendAligned, true);
    assert.equal(q.breaks.M15, p === buy ? 'FAILED_UP' : 'FAILED_DOWN');
    assert.ok(q.flags.includes('M15 phá vỡ giả theo hướng đề xuất'));
    const other = p === buy ? sell : buy;
    const against = signalQuality(c, snap, other, proof(other), now);
    assert.equal(against.trendAligned, false);
    assert.ok(against.flags.includes('H4 ngược hướng đề xuất'));
    assert.ok(!against.flags.includes('M15 phá vỡ giả theo hướng đề xuất'));
  });
}

test('no gross fallback for unknown, invalid, stale or mismatched costs, target or proof', () => {
  for (const patch of [{ account_currency: 'USD' }, { approved: false }, { side: 'sell' }, { symbol: 'OTHER' },
    { config: {} }, { config: { costs_per_lot: -1, costs_currency: 'USC' } }, { loss_per_lot: Infinity },
    { buffer_points: 5 }, { stressed_stop_price: 9.1 }, { stop_distance_points: 0 }]) {
    assert.equal(estimatedNetR(buy, { ...proof(buy), ...patch }, now), null);
  }
  assert.equal(estimatedNetR(buy, proof(buy), now + 30001), null);
  for (const take_profit of [[], [10], [12, 8], [NaN]]) {
    assert.equal(estimatedNetR({ ...buy, take_profit }, proof(buy), now), null);
  }
});

test('volatile, unclear, gaps, ranging and net loss are reported without a fabricated score', () => {
  const c = contextFixture('SIM', now);
  c.regime.H4.regime = 'VOLATILE';
  c.regime.H1.regime = 'UNCLEAR';
  c.quality.gaps.M15 = 1;
  const r = proof(buy);
  r.config.costs_per_lot = 180;
  const q = signalQuality(c, snapshotFixture('SIM', now), buy, r, now);
  assert.equal(q.trendAligned, false);
  assert.equal(q.regimes.M15, 'RANGING');
  assert.equal(q.breaks.M15, 'UNAVAILABLE');
  assert.match(q.flags.join(';'), /H4 biến động mạnh.*H1 chưa rõ.*M15 có khoảng trống.*không bù chi phí/);
});
