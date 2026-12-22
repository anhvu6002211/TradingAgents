// Offline only: clock, candles, analyst reports and all ports are synthetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import {observe,reconcile,quarter,closeSlot} from '../dist/forex/opportunity.js';

const symbol='BTCUSDc', base=Date.UTC(2026,11,21,17), iso=t=>new Date(t).toISOString();
const p={symbol,side:'BUY',low:9.5,high:10,invalidation:9,retest:true,bars:4};
const hold=`FINAL_DECISION: ${JSON.stringify({symbol,decision:'HOLD'})}`;
const line=plan=>`M15_WATCH: ${JSON.stringify(plan)}\n${hold}`;
const initial=plan=>reconcile(undefined,line(plan),symbol,base+2000);
function series(now,bar={}) {
  const close=closeSlot(now);
  return {symbol,timeframe:'M15',as_of_utc:iso(now),quality:{valid:true,stale:false,last_closed_close_utc:iso(close)},
    candles:[{time_utc:iso(close-quarter),closed:true,open:9.8,high:11,low:9.6,close:10.2,...bar}]};
}
const step=(o,n,bar)=>observe(o,series(base+n*quarter,bar),base+n*quarter);

test('no free text, duplicate markers, escaped duplicate keys, fake order fields or wrong symbol',()=>{
  for(const value of ['Observe 10.2\n'+hold,line(p)+'\n'+line(p),line(p).replace('"low":',String.raw`"l\u006fw":7,"low":`),
    ...[{symbol:'ETHUSDc'},{entry:1},{low:11},{invalidation:9.5},{bars:9},{retest:'true'},{bars:1}].map(d=>line({...p,...d}))])
    assert.equal(reconcile(undefined,value,symbol,base),undefined);
});
test('original level and deadline survive repeated HOLD and unreasoned moves',()=>{
  const o=initial(p), later=base+quarter;
  assert.equal(reconcile(o,hold,symbol,later),o);
  assert.equal(reconcile(o,line({...p,bars:8}),symbol,later),o);
  const next=line({...p,high:11});
  const denied=reconcile(o,next,symbol,later);
  assert.equal(denied.issue,'NO_REASON');assert.equal(denied.plan.high,10);
  const ok=reconcile(o,'WATCH_CHANGE: STRUCTURE_CHANGED\n'+next,symbol,later);
  assert.equal(ok.plan.high,11);assert.equal(ok.previous.high,10);assert.equal(ok.expires,o.expires);
  assert.equal(reconcile(o,'WATCH_CHANGE: SETUP_WITHDRAWN\n'+hold,symbol,later).phase,'WITHDRAWN');
});
test('strict BUY/SELL closes, distinct retest, expiry and invalidation before confirmation',()=>{
  const buy=initial(p);
  assert.equal(step(buy,1,{close:10}).phase,'WAIT_CLOSE');
  const first=step(buy,1);
  assert.equal(first.phase,'WAIT_RETEST');assert.equal(step(first,1),first);
  assert.equal(step(first,2,{low:9}).phase,'INVALIDATED');
  assert.equal(step(first,2).phase,'CONFIRMED');
  const sell=initial({...p,side:'SELL',invalidation:11});
  const broken=step(sell,1,{low:9,close:9.4,high:10});
  assert.equal(broken.phase,'WAIT_RETEST');
  assert.equal(step(broken,2,{low:9,close:9.2,high:10}).phase,'CONFIRMED');
  assert.equal(step(broken,2,{low:9,close:9.2,high:11}).phase,'INVALIDATED');
  assert.equal(step(initial({...p,retest:false,bars:1}),1,{close:10}).phase,'EXPIRED');
  assert.equal(step(buy,2).phase,'GAP');assert.equal(step(buy,5).phase,'EXPIRED');
});
test('M15 diagnostics preserve the rejection reason and never return candle data',()=>{
  const now=base+quarter, o=initial(p);
  for(const [reason,change] of [
    ['FUTURE',s=>s.as_of_utc=iso(now+4)],['STALE',s=>s.quality.stale=true],
    ['MISSING',s=>s.candles=[]],['MISSING',s=>s.quality.last_closed_close_utc=iso(base)],
    ['FORMAT',s=>s.candles[0].closed=false],['QUALITY',s=>s.quality.valid=false],
    ['WRONG_SERIES',s=>s.symbol='OTHER']]) {
    const data=series(now), failures=[];change(data);
    const next=observe(o,data,now,f=>failures.push(f));
    assert.equal(next.issue,'NO_DATA');assert.equal(next.lastClose,base);
    assert.deepEqual(failures,[reason==='FUTURE'?{reason,leadMs:4}:{reason}]);
  }
});

test('stale, shifted, future, forming, malformed or cross-symbol evidence never confirms',()=>{
  const now=base+quarter, o=initial({...p,retest:false});
  for(const change of [s=>s.quality.stale=true,s=>s.quality.valid=false,s=>s.symbol='EURUSDc',s=>s.as_of_utc=iso(now+1),
    s=>s.candles[0].closed=false,s=>s.candles[0].high=8,s=>s.candles[0].time_utc=iso(now),s=>s.candles.push(s.candles[0])]) {
    const data=series(now);change(data);const next=observe(o,data,now);
    assert.equal(next.issue,'NO_DATA');assert.equal(next.lastClose,base);assert.equal(next.phase,'WAIT_CLOSE');
  }
});
