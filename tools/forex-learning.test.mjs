import test from 'node:test';
import assert from 'node:assert/strict';
import { backtest } from './forex-backtest.mjs';
import { ready, sized, sizeArgs } from './forex-context-fixture.mjs';

// Synthetic prices only. One price unit is 100 money units/lot; buffer .25, fee .05.
const start = Date.UTC(2026,0,5,12), step = 900000;
const iso = t => new Date(t).toISOString();
const bar = (i, open=10, high=10.5, low=9.5, close=10) =>
  ({symbol:'SIM', time_utc:iso(start+i*step), open, high, low, close});
function signal({i=0, sell=false, limit=false, delay=0, pattern='NONE'}={}) {
  const at = start+i*step+delay, sign = sell ? -1 : 1;
  const ai = {...ready('SIM', sell?'SELL':'BUY',10,10-sign), order_type:limit?'LIMIT':'MARKET',
    take_profit:[10+4*sign,10+2*sign]};
  const riskEngine = {...sized(sizeArgs(ai),at), account_currency:'USC', config:{costs_per_lot:5,costs_currency:'USC'},
    buffer_points:25, stop_distance_points:100, stressed_stop_price:10-1.25*sign, loss_per_lot:125};
  const trend = sell?'TRENDING_DOWN':'TRENDING_UP';
  const quality = {regimes:{H4:trend,H1:trend,M15:trend}, breaks:{H1:'NONE',M15:pattern}, netR:99,
    asOf:{H4:iso(start),H1:iso(start+Math.floor(i/4)*4*step),M15:iso(start+i*step)}};
  return {type:'signal',signal:{symbol:'SIM',cycle_id:`cycle${i}`,at:iso(at),final:ai.decision,
    displayStatus:ai.decision,proposal_id:ai.proposal_id,ai,riskEngine,quality}};
}
const near = (a,b) => assert.ok(Math.abs(a-b)<1e-10,`${a} != ${b}`);

test('learning scores winning overlap independently while baseline keeps one position', () => {
  const a = signal({pattern:'FAILED_UP'}), b = signal({i:1});
  const report = backtest([a,b],[bar(0),bar(1,10,12,10)]);
  assert.equal(report.baseline.count,1);
  near(report.baseline.netR,1.7/1.3);
  assert.equal(report.learning.observations.length,2);
  const [first, second] = report.learning.observations;
  assert.equal(first.symbol,'SIM'); assert.equal(first.selection,'selected');
  assert.equal(first.reason,'target'); near(first.r,1.7/1.3); assert.equal(first.classification,'win');
  assert.equal(second.symbol,'SIM'); assert.equal(second.selection,'overlap');
  assert.equal(second.reason,'target'); near(second.r,1.7/1.3); assert.equal(second.classification,'win');
  assert.equal(report.learning.bySymbol.SIM.count,2);
  assert.equal(report.learning.bySymbol.SIM.wins,2);
  assert.equal(report.learning.bySymbol.SIM.losses,0);
  near(report.learning.bySymbol.SIM.netR,2*1.7/1.3);
});
test('learning distinguishes missingBars from pending before the next bar closes', () => {
  const pending = backtest([signal()],[bar(0)],{horizon:4,cutoff:start+2*step-1});
  assert.equal(pending.learning.observations.length,1);
  const p = pending.learning.observations[0];
  assert.equal(p.symbol,'SIM'); assert.equal(p.selection,'selected'); assert.equal(p.reason,'pending');
  assert.equal(p.r,null); assert.equal(p.classification,'unknown');
  assert.equal(pending.learning.bySymbol.SIM?.count ?? 0,0);
  const missing = backtest([signal()],[bar(0),bar(2,10,12,10)],{cutoff:start+3*step});
  assert.equal(missing.learning.observations.length,1);
  const m = missing.learning.observations[0];
  assert.equal(m.symbol,'SIM'); assert.equal(m.selection,'selected'); assert.equal(m.reason,'missingBars');
  assert.equal(m.r,null); assert.equal(m.classification,'unknown');
  assert.equal(missing.learning.bySymbol.SIM?.count ?? 0,0);
});
test('learning marks an unfilled LIMIT as missed', () => {
  const untouched = [0,1,2,3].map(i => bar(i,11,12,10.5,11));
  const report = backtest([signal({limit:true})],[...untouched,bar(4,10,12,10)]);
  assert.equal(report.learning.observations.length,1);
  const o = report.learning.observations[0];
  assert.equal(o.symbol,'SIM'); assert.equal(o.selection,'selected'); assert.equal(o.reason,'unfilled');
  assert.equal(o.r,null); assert.equal(o.classification,'missed');
  assert.equal(report.learning.bySymbol.SIM?.count ?? 0,0);
});
test('learning classifies timeout net of costs as loss', () => {
  const report = backtest([signal()],[bar(0,10,10.5,9.8,10.2)],{horizon:1});
  assert.equal(report.learning.observations.length,1);
  const o = report.learning.observations[0];
  assert.equal(o.symbol,'SIM'); assert.equal(o.selection,'selected'); assert.equal(o.reason,'timeout');
  near(o.r,-0.1/1.3); assert.equal(o.classification,'loss');
  assert.equal(report.learning.bySymbol.SIM.count,1);
  assert.equal(report.learning.bySymbol.SIM.wins,0);
  assert.equal(report.learning.bySymbol.SIM.losses,1);
  near(report.learning.bySymbol.SIM.netR,-0.1/1.3);
});
