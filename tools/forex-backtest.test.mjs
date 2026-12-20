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

test('v1 scores the plan, not future prices, stored R, portfolio selection or fill',()=>{
  const a=signal();
  a.signal.score={total:100};
  const expected={version:1,total:70,reward:20,trend:40,confirmation:10};
  for(const bars of [[],[bar(0,10,12,10)],[bar(0,10,10,8)]]) {
    const replay=backtest([a],bars);
    assert.deepEqual(replay.learning.observations[0].score,expected);
  }
  const b=signal({limit:true,i:1});
  const replay=backtest([a,b,b],[]);
  assert.equal(replay.skipped.duplicate,1);
  assert.equal(replay.learning.observations[1].selection,'overlap');
  assert.deepEqual(replay.learning.observations[1].score,expected);
});
test('v1 scores both directions, costs, partial alignment and traps, never guesses missing evidence',()=>{
  const score=s=>backtest([s],[]).learning.observations[0].score;
  for(const sell of [false,true]) {
    const side=sell?'DOWN':'UP', s=signal({sell,pattern:side});
    const q=s.signal.quality;
    q.breaks.H1=side;
    for (const [distance,reward] of [[1.5,0],[2,20],[2.5,30],[3,40]]) {
      s.signal.ai.take_profit=[10+(sell?-distance:distance)];
      assert.deepEqual(score(s),{version:1,reward,trend:40,confirmation:20,total:60+reward});
    }
    q.regimes.H4='RANGING'; q.regimes.M15='VOLATILE';
    for(const pattern of ['FAILED_'+side,'WHIPSAW']) {
      q.breaks.M15=pattern;
      assert.deepEqual(score(s),{version:1,reward:40,trend:15,confirmation:0,total:55});
    }
    q.breaks.H1='UNAVAILABLE';
    assert.equal(score(s),null);
    q.breaks.H1=side; q.regimes.M15='UNAVAILABLE';
    assert.equal(score(s),null);
  }
});

test('market uses next complete bar, not signal bar; nearest TP, verified fees, not stored R',()=>{
  const report=backtest([signal({delay:1000})],[bar(0,10,11,8),bar(1,10,12,10)]);
  near(report.baseline.netR,1.7/1.3);
  assert.equal(report.baseline.reasons.target,1);
  assert.deepEqual(report.thresholds.map(t=>t.count),[1,0,0]);
  assert.equal(report.baseline.groups['H4:TRENDING_UP'].wins,1);
});
test('SELL target, adverse gaps past stop, SL first on both hits, favorable opening gap',()=>{
  const run = bars=>backtest([signal({sell:true})],bars).baseline;
  near(run([bar(0,10,10,8)]).netR,1.7/1.3);
  near(run([bar(0),bar(1,12,12,10)]).netR,-2.3/1.3);
  const both=run([bar(0,10,11,8)]);
  assert.equal(both.reasons.ambiguousStop,1); near(both.netR,-1);
  near(run([bar(0),bar(1,7,12,7)]).netR,1.7/1.3);
});
test('LIMIT touch does not claim TP before a fill; expire at 60 minutes from signal',()=>{
  const s=signal({limit:true});
  const held=backtest([s],[bar(0,11,12,10,10.5)],{horizon:1}).baseline;
  assert.equal(held.reasons.timeout,1); near(held.netR,.2/1.3);
  const untouched=[0,1,2,3].map(i=>bar(i,11,12,10.5,11));
  assert.equal(backtest([s],[...untouched,bar(4,10,12,10)]).baseline.reasons.unfilled,1);
  assert.equal(backtest([signal({limit:true,delay:1})],[...untouched,bar(4)]).baseline.reasons.unfilled,1);
  const short=signal({limit:true,sell:true});
  near(backtest([short],[bar(0,9,10,8,8)]).baseline.netR,1.7/1.3);
});
test('scenarios enforce a single position independently and sort signals chronologically',()=>{
  const a=signal({pattern:'FAILED_UP'}), b=signal({i:1});
  b.signal.quality.regimes.H4='RANGING';
  const report=backtest([b,a,a],[bar(0),bar(1,10,12,10)]);
  assert.equal(report.skipped.duplicate,1);
  assert.equal(report.baseline.overlap,1);
  assert.equal(report.baseline.groups['breakout:rejected'].count,1);
  assert.equal(report.clearBreakout.filtered,1);
  assert.equal(report.clearBreakout.count,1);
  assert.equal(report.clearBreakout.overlap,0);
  assert.equal(report.aligned.filtered,1);
});
test('unknown pattern never counts as clear; gaps cannot manufacture a win or timeout',()=>{
  const r=backtest([signal({pattern:'UNAVAILABLE'})],[bar(0),bar(2,10,12,10)]);
  assert.equal(r.baseline.count,0); assert.equal(r.baseline.reasons.missingBars,1);
  assert.equal(r.clearBreakout.filtered,1);
  assert.equal(backtest([signal()],[bar(0,13,13,10)]).baseline.reasons.openOutsidePlan,1);
});
test('missing bars reserve the remaining horizon, including possible pending fills',()=>{
  const pending=backtest([signal({limit:true}),signal({i:2})],[bar(2)],{horizon:1});
  assert.equal(pending.baseline.overlap,1);
  assert.equal(pending.baseline.reasons.missingBars,1);
  const active=backtest([signal(),signal({i:2})],[bar(0),bar(2)],{horizon:2});
  assert.equal(active.baseline.overlap,0);
  assert.equal(active.baseline.reasons.missingBars,2);
});
test('insufficient historical evidence and invalid timing explicitly excluded',()=>{
  const rows=Array.from({length:5},()=>signal().signal);
  delete rows[0].ai.order_type; delete rows[1].riskEngine.config.costs_currency;
  delete rows[2].quality; rows[3].quality.asOf.M15=iso(start+step); rows[4].final='HOLD';
  const r=backtest(rows,[]);
  assert.equal(r.eligible,0);
  assert.deepEqual(r.skipped,{missingOrderType:1,missingCostProof:1,missingQuality:1,invalidEvidenceTime:1,hold:1});
});
test('decimal boundaries agree between score, full replay and holdout candidates',()=>{
  for(const [tp,points,n] of [[1.10099999,0,0],[1.101,20,1],[1.1015,30,2],[1.102,40,3]]) {
    const s=signal().signal;
    Object.assign(s.ai,{entry:1.100,stop_loss:1.099,take_profit:[tp]});
    Object.assign(s.riskEngine,{entry_price:1.1,stop_loss_price:1.099,stressed_stop_price:1.099,buffer_points:0});
    s.riskEngine.config.costs_per_lot=0;
    const r=backtest([s],[bar(0,1.1,1.103,1.1,1.101)],{splitAt:start+step,horizon:1,cutoff:start+2*step});
    assert.equal(r.learning.observations[0].score.reward,points);
    for(const rows of [r.thresholds,r.strategy.bySymbol.SIM.train.candidates]) assert.equal(rows.filter(x=>x.count).length,n);
  }
});
test('reject sub-ms timestamps before replay and deduplicate UUID case variants',()=>{
  const s=signal().signal;
  s.cycle_id='c1d14209-572d-45a2-a6cf-000000000001';
  const rows=['123100','123900'].map(frac=>({...s,at:s.at.replace('000Z',frac+'Z')}));
  const r=backtest([...rows,s,{...s,cycle_id:s.cycle_id.toUpperCase()}],[]);
  assert.deepEqual(r.skipped,{unsupportedTimePrecision:2,duplicate:1});
  assert.equal(r.eligible,1);
});
test('invalid candles, forming candles, duplicate keys and invalid horizon rejected',()=>{
  assert.throws(()=>backtest([],[bar(0),bar(0)]),/DUPLICATE_BAR/);
  for(const b of [bar(0,10,9,8),bar(.5),bar(0,NaN)]) assert.throws(()=>backtest([],[b]),/INVALID_BAR/);
  assert.throws(()=>backtest([],[bar(0)],{cutoff:start+step-1}),/INVALID_BAR/);
  assert.throws(()=>backtest([],[],{horizon:0}),/INVALID_PARAMETERS/);
});
