import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectBars, collectSignals, collectFiles } from './forex-history.mjs';
import { replaySignal } from './forex-context-fixture.mjs';
import { backtest } from './forex-backtest.mjs';
import { signalJournal } from './forex-signal-journal.mjs';
import { readDecision } from '../dist/forex/entry-contract.js';
import { estimatedNetR } from '../dist/forex/signal-quality.js';
const validators = {readDecision,estimatedNetR};

const symbol='EURUSDc', t=Date.UTC(2026,0,5,12), end=t+900000;
const iso=n=>new Date(n).toISOString();
function signal() {
  return replaySignal(symbol,t,'c1d14209-572d-45a2-a6cf-32a7075e1e47');
}
function snapshot() {
  const frame=(open,close)=>({columns:['time_utc','open','high','low','close','tick_volume','spread_points'],
    quality:{valid:true,stale:false,last_closed_close_utc:iso(close)},rows:[[iso(open),10,12,10,11,100,null]]});
  return {symbol,as_of_utc:iso(end),analysis_allowed:true,timeframes:{H4:frame(t-14400000,t),H1:frame(t-3600000,t),M15:frame(t,end)}};
}

test('snapshot import uses capture time and verified frame end, not just import time',()=>{
  const snap=snapshot();
  assert.equal(collectBars([snap,snap],end).duplicates,3);
  assert.throws(()=>collectBars([{...snap,as_of_utc:iso(t)}],end));
  assert.throws(()=>collectBars([{...snap,analysis_allowed:false}],end));
  snap.timeframes.M15.quality.last_closed_close_utc=iso(t);
  assert.throws(()=>collectBars([snap],end));
});
test('signal export strips free text and balances, rejects tagged simulations and missing fees',()=>{
  const s=signal(), bad=signal();
  delete bad.riskEngine.config.costs_currency;
  const result=collectSignals([s,{type:'signal',signal:s},{mock:true,...s},bad],end);
  assert.equal(result.signals.length,1);
  assert.deepEqual(result.skipped,{duplicate:1,synthetic:1,missingCostProof:1});
  assert.doesNotMatch(JSON.stringify(result.signals),/omit|balance|123456/);
  const conflict=signal(); conflict.ai.take_profit=[13];
  assert.throws(()=>collectSignals([s,conflict],end),/CONFLICTING_SIGNAL/);
});
test('journal snapshots validated evidence, preserves order and replays without raw text',async ctx=>{
  const dir=await mkdtemp(join(tmpdir(),'desk-learning-'));
  ctx.after(()=>rm(dir,{recursive:true,force:true}));
  const warnings=[], journal=signalJournal({dir,validators,warn:x=>warnings.push(x)});
  const s=signal();
  journal.record({type:'poll'});
  journal.record({type:'signal',signal:{...s,final:'HOLD'}});
  journal.record({type:'signal',signal:s});
  s.cycle_id='9dfb0777-5838-40cc-bc51-ae61e45b6ab8';
  journal.record({type:'signal',signal:s});
  delete s.riskEngine.config.costs_currency;
  journal.record({type:'signal',signal:s});
  await journal.drain();
  const text=await readFile(join(dir,'learning-signals.jsonl'),'utf8');
  assert.doesNotMatch(text,/omit|balance|123456/);
  const rows=text.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.map(row=>row.cycle_id),[signal().cycle_id,s.cycle_id]);
  assert.ok(Math.abs(rows[0].quality.netR-1.7/1.3)<1e-10);
  const report=backtest(rows,collectBars([snapshot()],end).bars.M15,{cutoff:end});
  assert.equal(report.baseline.count,1);
  assert.equal(report.learning.bySymbol[symbol].wins,2);
  assert.deepEqual(warnings,['JOURNAL_INELIGIBLE']);
});
test('full or damaged journal never overwrites existing data, even if warnings throw',async ctx=>{
  const dir=await mkdtemp(join(tmpdir(),'desk-learning-'));
  ctx.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'learning-signals.jsonl');
  const warnings=[];
  for (const [previous,maxBytes] of [['{}\n',4],['partial',10000]]) {
    await writeFile(path,previous);
    const journal=signalJournal({dir,validators,maxBytes,warn:x=>{warnings.push(x);throw Error('offline');}});
    for (let i=0;i<2;i++) journal.record({type:'signal',signal:signal()});
    await journal.drain();
    assert.equal(await readFile(path,'utf8'),previous);
  }
  assert.deepEqual(warnings,['JOURNAL_FULL','JOURNAL_IO_ERROR']);
});

test('JSONL import through saved backtest output, no overwrites',async ctx=>{
  const dir=await mkdtemp(join(tmpdir(),'desk-history-'));
  ctx.after(()=>rm(dir,{recursive:true,force:true}));
  const a=join(dir,'history.jsonl'), b=join(dir,'in.jsonl'), out=join(dir,'result');
  await writeFile(a,JSON.stringify(snapshot())+'\n');
  await writeFile(b,JSON.stringify(signal())+'\n');
  const summary=await collectFiles(a,b,out,end);
  assert.equal(summary.scored,1);
  const load=async file=>JSON.parse(await readFile(join(out,file),'utf8'));
  const report=await load('report.json');
  assert.equal(report.baseline.wins,1);
  assert.deepEqual(report,backtest([await load('signals.jsonl')],[await load('closed-m15.jsonl')],{cutoff:end}));
  assert.equal((await load('manifest.json')).coverage[symbol].H4.count,1);
  await assert.rejects(collectFiles(a,b,out,end),{code:'EEXIST'});
});
