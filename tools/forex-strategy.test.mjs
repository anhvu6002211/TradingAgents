import test from 'node:test';
import assert from 'node:assert/strict';
import { backtest } from './forex-backtest.mjs';
import { ready, sized, sizeArgs } from './forex-context-fixture.mjs';

// Synthetic chronological data. Even hours have planned net R > 2, odd hours < 1.
const hour=3600000, start=Date.UTC(2026,0,5), splitAt=start+60*hour;
const iso=t=>new Date(t).toISOString();
function fixture(n=90, reverseTest=false, symbol='SIM') {
  const signals=[], bars=[];
  for(let i=0;i<n;i++) {
    const at=start+i*hour, highRR=i%2===0, sign=highRR?1:-1;
    const win=reverseTest && at>=splitAt ? !highRR : highRR;
    const ai={...ready(symbol,sign===1?'BUY':'SELL',10,10-sign),order_type:'MARKET',take_profit:[highRR?13:9]};
    const riskEngine={...sized(sizeArgs(ai),at), account_currency:'USC',config:{costs_per_lot:5,costs_currency:'USC'},
      buffer_points:25,stop_distance_points:100,stressed_stop_price:10-1.25*sign,loss_per_lot:125};
    const quality={regimes:{H4:highRR?'TRENDING_UP':'VOLATILE',H1:'RANGING',M15:'RANGING'},breaks:{H1:'NONE',M15:'NONE'},
      asOf:{H4:iso(at-at%(4*hour)),H1:iso(at),M15:iso(at)}};
    signals.push({symbol,cycle_id:`s${i}`,at:iso(at),final:ai.decision,displayStatus:ai.decision,proposal_id:ai.proposal_id,ai,riskEngine,quality});
    const exit=win?ai.take_profit[0]:ai.stop_loss;
    bars.push({symbol,time_utc:iso(at),open:10,high:Math.max(exit,10),low:Math.min(exit,10),close:exit});
  }
  return {signals,bars};
}
const options={splitAt,horizon:1,cutoff:start+100*hour};
const run=({signals,bars},opts=options)=>backtest(signals,bars,opts).strategy;

test('changing only holdout returns cannot change the training choice; no fallback to another threshold',()=>{
  const positive=run(fixture()), negative=run(fixture(90,true));
  const a=positive.bySymbol.SIM, b=negative.bySymbol.SIM;
  assert.equal(a.frozenMinNetR,1);
  assert.equal(a.frozenMinNetR,b.frozenMinNetR);
  assert.deepEqual(a.train,b.train);
  assert.equal(a.status,'REVIEW_ONLY');
  assert.equal(b.status,'NOT_CONFIRMED');
  assert.equal(a.test.selected.count,15);
  assert.equal(b.test.selected.losses,15);
  assert.equal(positive.diagnostics.test.groups['side:BUY'].wins,15);
  assert.equal(positive.diagnostics.test.groups['side:SELL'].losses,15);
  assert.ok(positive.diagnostics.test.groups['session:EUROPE_US'].count>0);
  assert.deepEqual(positive.diagnostics.test.highLossRegimes,['H4:VOLATILE']);
});
test('score learning freezes the lower qualifying floor and never retunes on holdout outcomes',()=>{
  const study = f=>run(f).bySymbol.SIM.scoreStudy;
  const positive=study(fixture()), reversed=study(fixture(90,true));
  assert.deepEqual(positive.candidates,reversed.candidates);
  assert.equal(positive.frozenMinScore,50);
  assert.equal(reversed.frozenMinScore,50);
  assert.equal(positive.status,'REVIEW_ONLY');
  assert.equal(reversed.status,'NOT_CONFIRMED');
  assert.equal(reversed.selected.losses,15);
  assert.equal(study(fixture(58)).status,'INSUFFICIENT_TRAIN');
  assert.equal(study(fixture(88)).status,'INSUFFICIENT_TEST');
  const missing=fixture(); missing.bars.shift();
  assert.equal(study(missing).frozenMinScore,null);
  const unscored=fixture();
  for(const s of unscored.signals) s.quality.regimes.M15='UNAVAILABLE';
  assert.equal(study(unscored).status,'INSUFFICIENT_TRAIN');
});
test('per-symbol comparisons isolate simultaneous symbols from the portfolio baseline',()=>{
  const a=fixture(), b=fixture(90,true,'ALT');
  const report=backtest([...a.signals,...b.signals],[...a.bars,...b.bars],options);
  assert.equal(report.baseline.overlap,90);
  assert.equal(report.strategy.bySymbol.SIM.status,'REVIEW_ONLY');
  assert.equal(report.strategy.bySymbol.ALT.status,'NOT_CONFIRMED');
});
test('no threshold if sample is too small, bars are missing or clear-only already does as well',()=>{
  assert.equal(run(fixture(29)).bySymbol.SIM.status,'INSUFFICIENT_TRAIN');
  // 58 baseline outcomes but only 29 pass the most lenient threshold.
  assert.equal(run(fixture(58)).bySymbol.SIM.status,'INSUFFICIENT_TRAIN');
  assert.equal(run(fixture(88)).bySymbol.SIM.status,'INSUFFICIENT_TEST');
  const rows=fixture(); rows.bars.shift();
  assert.equal(run(rows).bySymbol.SIM.status,'INSUFFICIENT_TRAIN');
  const same=fixture();
  for(const s of same.signals) if(s.final==='SELL') s.quality.breaks.H1='FAILED_DOWN';
  const report=run(same).bySymbol.SIM;
  assert.equal(report.frozenMinNetR,null);
  assert.equal(report.status,'NO_TRAIN_IMPROVEMENT');
  assert.equal(report.test.selected,null);
});
test('purge by possible holding window even on early TP, include LIMIT lifetime and censor recent signals',()=>{
  const f=fixture(63);
  f.signals[59].ai.order_type='LIMIT';
  const r=run(f,{...options,horizon:4,cutoff:start+62.5*hour});
  assert.equal(r.purged,1);
  assert.equal(r.trainCount,59);
  assert.equal(r.testCount,2);
  assert.equal(r.immature,1);
});
test('same-symbol alternatives are excluded before learning, regardless of input order',()=>{
  const f=fixture();
  const second=structuredClone(f.signals[0]);
  second.cycle_id='alternative'; second.ai.take_profit=[10.2];
  const a=run({...f,signals:[second,...f.signals]});
  const b=run({...f,signals:[...f.signals,second]});
  assert.deepEqual(a,b);
  assert.equal(a.excludedTies,2);
  assert.equal(a.trainCount,59);
  assert.equal(a.bySymbol.SIM.scoreStudy.status,'INSUFFICIENT_TRAIN');
});
test('automatic split uses whole UTC days; reject invalid manual split',()=>{
  assert.equal(run(fixture(12),{horizon:1}).status,'INSUFFICIENT_DAYS');
  assert.equal(run(fixture(),{horizon:1}).splitUtc,iso(start+48*hour));
  for(const splitAt of [NaN,options.cutoff,start+1]) assert.throws(()=>run(fixture(1),{...options,splitAt}),/INVALID_SPLIT/);
});
