import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {tradingSymbols} from './deepseek-profile.mjs';
import {allHold,readerEnv,shadowScanner,roster} from './desk-scanner.mjs';
import {dashboard,flush} from './forex-web-fixture.mjs';
const H=3600000, start=Date.parse('2026-12-01T10:00:00Z');
const markets=()=>tradingSymbols.map(symbol=>({symbol,failed:false,running:false,dataIssue:null,feeIssue:null,
  total:8,completed:8,analyzedH1Close:new Date(start).toISOString(),result:{at:new Date(start).toISOString(),final:'HOLD',displayStatus:'HOLD',duplicate:false}}));
const candidate={symbol:'AUDJPYc',entry:100,fee:0.01,side:1,score:80,rr:2};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'desk-v3-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ctx={time:start,enabled:true,requests:[],file:join(dir,'journal.json')};
  ctx.read=async req=>({at:ctx.time,valid:20,rows:req.scan?[candidate]:[],quotes:{AUDJPYc:{time:ctx.time,bid:101,ask:102}}});
  ctx.create=(getMarkets=markets)=>shadowScanner({file:ctx.file,allowed:()=>ctx.enabled,markets:getMarkets,now:()=>ctx.time,
    read:(req,signal)=>{ctx.requests.push(req);return ctx.read(req,signal);}});
  return ctx;
}
function intelligenceFixture(ctx, onTop) {
  const diagnostics=roster.split(',').map(symbol=>({symbol,valid:false,reason:'STALE_TICK'}));
  const row=diagnostics.find(r=>r.symbol==='AUDJPYc');
  Object.assign(row,{valid:true,reason:'LOW_NET_RR',side:-1,h4:'TRENDING_DOWN',h1:'RANGING',m15:'UNCLEAR',
    spread:1,setup:'BREAKOUT',rr:1.2,entry:100,fee:0.01,outcomes:{1:999}});
  const data={diagnostics,valid:1,rows:[],funnel:{extras:1,setup:0,score:0,shortlist:0}};
  const create=()=>shadowScanner({file:ctx.file,allowed:()=>true,markets,now:()=>ctx.time,intelligence:true,onTop,
    read:async req=>{ctx.requests.push(req);return {...data,at:ctx.time,quotes:{AUDJPYc:{time:ctx.time,bid:98,ask:99}}};}});
  return {create,data,row};
}
test('V3.1.1 keeps frame ages and retry flags across reloads, never enables recovery for Top 1',async t=>{
  for(const onTop of [undefined,()=>assert.fail('no selection')]) {
    const ctx=fixture(t),{data,row}=intelligenceFixture(ctx);
    Object.assign(data.diagnostics[0],{reason:'STALE_BARS',retry:true,ages:{H4:300,H1:-5,M15:900,raw:'ignored'}});
    Object.assign(row,{retry:true,ages:{H4:300,H1:300,M15:300}});
    const reads=[];
    const open=()=>shadowScanner({file:ctx.file,allowed:()=>true,markets,now:()=>start,intelligence:true,recovery:true,onTop,
      read:async(req,signal,detailed,recovery)=>{reads.push([detailed,recovery]);return {...data,at:start,quotes:{}};}});
    await open().poll();const view=open().view(); assert.deepEqual(reads,[[!onTop,!onTop]]);
    if(onTop){assert.equal(view.diagnostics,undefined);continue;}
    assert.deepEqual(view.diagnostics[0].ages,{H4:300,M15:900});
    const d=dashboard();await d.send({liveSession:'fixture',markets:markets(),signals:[],positions:[],paused:false,
      tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,shadow:view});
    assert.match(d.el('shadow-freshness').textContent,/Đọc lại: 2 mã.*Hợp lệ sau đọc lại: 1/);
    assert.match(d.el('shadow-diagnostics').textContent,/15 phút · quá hạn/);assert.deepEqual(d.posts,[]);
  }
});
test('V3.1 rejected setups are separate, timed, fee-adjusted and never backfilled',async t=>{
  const ctx=fixture(t), {create}=intelligenceFixture(ctx), first=create();await first.poll();
  const v=first.view(); assert.equal(v.status,'HOLD');assert.deepEqual(v.history,[]);
  assert.equal(v.diagnostics.length,29);assert.deepEqual(v.replay[0].rows[0].outcomes,{});
  assert.doesNotMatch(JSON.stringify(v),/"entry"|"fee"|999/);
  const d=dashboard();await d.send({liveSession:'fixture',markets:markets(),signals:[],positions:[],paused:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,shadow:v});
  assert.match(d.el('shadow-diagnostics').textContent,/AUDJPYc.*R\/R sau phí/);
  assert.match(d.el('shadow-replay').textContent,/AUDJPYc.*Giảm.*Chờ/);
  d.tick();d.requests.at(-1).reject(Error());await flush();assert.equal(d.el('shadow-replay').textContent,'');
  assert.deepEqual(d.posts,[]);
  const next=create();for(const dt of [H,H+15000,4*H+31000,8*H]) {ctx.time=start+dt;await next.poll();}
  assert.equal(next.view().diagnostics,undefined);
  const page=dashboard();
  await page.send({liveSession:'fixture',markets:markets(),signals:[],positions:[],paused:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,shadow:next.view()});
  page.el('replay-slip').value='3';page.el('replay-slip').onchange();
  assert.match(page.el('replay-stats').textContent,/1h: 1\/1 dương, TB 96\.00 bp.*4h: chưa đủ giá/);
  assert.deepEqual(page.posts,[]);
  assert.deepEqual(next.view().replay[0].rows[0].outcomes,{1:99,4:null,8:99});
  assert.deepEqual(ctx.requests.slice(1),[1,8].map(()=>({scan:false,quotes:['AUDJPYc']})));
});
test('malformed optional details and Top 1 profile cannot create replay or change a shortlist',async t=>{
  for(const onTop of [undefined,()=>assert.fail('never select a rejection')]) {
    const ctx=fixture(t), {row,create}=intelligenceFixture(ctx,onTop);
    if(!onTop) row.symbol='EURUSDc';
    const scanner=create(); await scanner.poll();assert.equal(scanner.view().status,'HOLD');
    assert.equal(scanner.view().replay,undefined);ctx.time+=H;await scanner.poll();assert.equal(ctx.requests.length,1);
  }
});
test('requires 5 distinct completed holds in this hour',()=>{
  const m=markets(); assert.ok(allHold(m,start));
  for(const delta of [{running:true},{failed:true},{dataIssue:'old'},{feeIssue:'missing'},{completed:7},{symbol:m[1].symbol},
    {result:{...m[0].result,displayStatus:'WATCHLIST'}},{result:{...m[0].result,duplicate:undefined}}]) {
    assert.equal(allHold([{...m[0],...delta},...m.slice(1)],start),false);
  }
  assert.equal(allHold(m,start+H),false);
});
test('three repeated HOLDs count for observation, without a second scan after restart',async t=>{
  const ctx=fixture(t), rows=markets();
  ctx.time=start+30*60000;
  for(const row of rows.slice(0,3)) row.result={...row.result,duplicate:true,at:new Date(ctx.time-1000).toISOString()};
  const original=structuredClone(rows);
  const scanner=ctx.create(()=>rows);
  assert.deepEqual(scanner.view().waiting,[]);
  await scanner.poll();
  assert.equal(scanner.view().status,'WATCH');
  assert.deepEqual(rows,original);
  for(const row of rows) row.result.duplicate=true;
  await scanner.poll();
  await ctx.create(()=>rows).poll();
  assert.deepEqual(ctx.requests,[{scan:true,quotes:[]}]);
  assert.equal(scanner.view().attemptCount,1);
});
test('repeat flag never overrides a stale, incomplete or blocked result',async t=>{
  const ctx=fixture(t), rows=markets();
  for(const row of rows) row.result.duplicate=true;
  assert.equal(allHold(rows,start),true);
  const r=rows[0].result;
  for(const delta of [{completed:7},{running:true},{failed:true},{dataIssue:'old'},{feeIssue:'missing'},
    {analyzedH1Close:new Date(start-H).toISOString()}, {result:{...r,at:new Date(start-1).toISOString()}},
    {result:{...r,at:new Date(start+1).toISOString()}},{result:{...r,final:'BUY'}},
    ...['DATA_HOLD','BLOCKED','CONDITIONAL','WATCHLIST'].map(displayStatus=>({result:{...r,displayStatus}}))]) {
    assert.equal(allHold([{...rows[0],...delta},...rows.slice(1)],start),false);
  }
  const scanner=ctx.create(()=>rows);
  const read=ctx.read;
  ctx.read=req=>{rows[0].result.displayStatus='BLOCKED';return read(req);};
  await scanner.poll();
  assert.equal(scanner.view().status,'FAILED');
  assert.deepEqual(scanner.view().history,[]);
});
test('isolated read process does not inherit API secrets or expand trading symbols',()=>{
  const env={MT5_PYTHON:'fake',MT5_TERMINAL_PATH:'test',MT5_LOGIN:'123',MT5_SERVER:'Exness-MT5Real1',MT5_TRADING_ENABLED:'0',
    MT5_READONLY_ACCOUNT:'real',MT5_ALLOWED_SYMBOLS:tradingSymbols.join(','),TRADINGAGENTS_MODEL_API_KEY:'not-a-key'};
  const child=readerEnv(env); assert.equal(child.MT5_ALLOWED_SYMBOLS.split(',').length,29);
  assert.equal(child.TRADINGAGENTS_MODEL_API_KEY,undefined);assert.equal(env.MT5_ALLOWED_SYMBOLS.split(',').length,5);
  assert.throws(()=>readerEnv({...env,MT5_TRADING_ENABLED:'1'}));
});
test('one hourly shortlist across restarts; evaluate due quotes only, never backfill',async t=>{
  const ctx=fixture(t), first=ctx.create();await first.poll();await first.poll();
  const scanner=ctx.create();await scanner.poll();assert.equal(ctx.requests.length,1);
  assert.equal(scanner.view().status,'WATCH');assert.ok(!('entry' in scanner.view().history[0].rows[0]));
  for(const ms of [H,4*H+31000,8*H+10000]) {ctx.time=start+ms;await scanner.poll();}
  assert.deepEqual(scanner.view().history[0].rows[0].outcomes,{1:99,4:null,8:99});
  assert.deepEqual(ctx.requests.slice(1),[1,8].map(()=>({scan:false,quotes:['AUDJPYc']})));
  assert.equal(JSON.parse(readFileSync(ctx.file))[0].rows[0].outcomes[4],null);
});
test('pause, cancellation, read failure and corrupt state cannot reach Desk actions',async t=>{
  const ctx=fixture(t);ctx.enabled=false; const scanner=ctx.create();await scanner.poll();assert.equal(ctx.requests.length,0);
  ctx.enabled=true;ctx.read=(_,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error())));
  const job=scanner.poll(); await scanner.poll(); scanner.stop();await job;
  assert.equal(ctx.requests.length,1);assert.equal(scanner.view().status,'PAUSED');
  writeFileSync(ctx.file,'bad'); const other=ctx.create(); await other.poll();assert.equal(other.view().status,'ERROR');
  assert.equal(readFileSync(ctx.file,'utf8'),'bad');
});
test('shadow results are display-only and cleared when disconnected',async t=>{
  const ctx=fixture(t),scanner=ctx.create(),d=dashboard();await scanner.poll();
  await d.send({liveSession:'fixture',markets:markets(),signals:[],positions:[],paused:false,tradingEnabled:true,
    autoTrade:false,autoPositionManagement:false,emergencyStop:false,shadow:scanner.view()});
  assert.match(d.el('shadow-rows').textContent,/AUDJPYc.*Tăng.*Chờ/);
  d.tick();d.requests.at(-1).reject(Error());await flush();assert.equal(d.el('shadow').hidden,true);
  assert.equal(d.el('shadow-rows').textContent,'');assert.deepEqual(d.posts,[]);
});
test('WAIT distinguishes a first H1, a blocked decision and an earlier scan without candidates',async t=>{
  const ctx=fixture(t), scanner=ctx.create();
  assert.equal(scanner.view().attemptCount,0);
  assert.equal(scanner.view().lastAttempt,null);
  ctx.read=async()=>({at:start,valid:18,rows:[],quotes:{}});
  await scanner.poll();
  ctx.time+=H;
  const rows=markets();
  Object.assign(rows[0],{completed:0,analyzedH1Close:null,nextH1Close:new Date(ctx.time+H).toISOString(),result:null});
  Object.assign(rows[1],{analyzedH1Close:new Date(ctx.time).toISOString(),result:{...rows[1].result,displayStatus:'BLOCKED'}});
  const next=shadowScanner({file:ctx.file,allowed:()=>true,markets:()=>rows,now:()=>ctx.time,read:async()=>assert.fail('unexpected scan')});
  const v=next.view();
  assert.equal(v.status,'WAIT');assert.equal(v.attemptCount,1);
  assert.deepEqual(v.lastAttempt,{at:start,status:'HOLD'});assert.deepEqual(v.history,[]);
  assert.match(v.waiting[0],/H1.*0\/8/);assert.match(v.waiting[1],/BLOCKED/);
  rows[0].result={displayStatus:'DATA_HOLD',dataReason:'Nến H4 đã quá hạn.'};
  assert.match(next.view().waiting[0],/H4 đã quá hạn/);
  rows[0].result.dataReason='private text';
  assert.doesNotMatch(next.view().waiting[0],/private text/);
  assert.equal(allHold(rows,ctx.time),false);
});
test('WAIT view exposes waiting symbols only and guards roster length',async t=>{
  const ctx=fixture(t);
  const create=rows=>shadowScanner({file:ctx.file,allowed:()=>ctx.enabled,markets:()=>rows,now:()=>ctx.time,read:req=>{ctx.requests.push(req);return ctx.read(req)}});
  const m=markets(),syms=m.map(r=>r.symbol);
  const isFor=(w,s)=>w===s||w.startsWith(s+':');
  const cases=[
    [0,rows=>rows.map((r,i)=>i===0?{...r,dataIssue:'RAW_ISSUE_SENTINEL'}:r),'RAW_ISSUE_SENTINEL'],
    [1,rows=>rows.map((r,i)=>i===1?{...r,running:true}:r)],
    [2,rows=>rows.map((r,i)=>i===2?{...r,result:{...r.result,displayStatus:'BLOCKED',final:'HOLD'}}:r)],
    [3,rows=>rows.map((r,i)=>i===3?{...r,result:{...r.result,displayStatus:'CONDITIONAL'}}:r)],
    [4,rows=>rows.map((r,i)=>i===4?{...r,result:{...r.result,duplicate:'true'}}:r)],
  ];
  for(const [idx,mutate,raw] of cases){
    const scanner=create(mutate(m)),v=scanner.view();
    assert.equal(v.status,'WAIT');
    assert.ok(Array.isArray(v.waiting));assert.ok(v.waiting.every(x=>typeof x==='string'));
    assert.equal(v.waiting.filter(x=>isFor(x,syms[idx])).length,1);
    if(raw) assert.ok(!JSON.stringify(v.waiting).includes(raw));
    await scanner.poll();assert.equal(ctx.requests.length,0);
  }
  const empty=create([]).view();
  assert.equal(empty.status,'WAIT');
  assert.ok(tradingSymbols.every(s=>empty.waiting.some(w=>isFor(w,s))));
  assert.equal(ctx.requests.length,0);
  const extra=[...m,{...m[0],symbol:'AUDUSDc'}];
  assert.equal(allHold(extra,start),false);
  const wrong=create(extra).view();
  assert.equal(wrong.status,'WAIT');
  assert.deepEqual(wrong.waiting,['Danh sách không đúng 5 mã']);
});
