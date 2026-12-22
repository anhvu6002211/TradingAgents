// Offline only. Compile tsconfig.build.json with --outDir .forex-desk/limit-offline-build --noEmitOnError
// Node >=22.15 (registerHooks), project .venv, and the isolated 8795 scheduler snapshot required.
import test from 'node:test';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import {limitInstructions} from '../.forex-desk/limit-offline-build/forex/entry-contract.js';
import assert from 'node:assert/strict';
import {createPaperAutoDesk, createLiveAutoDesk} from '../.forex-desk/limit-offline-build/forex/auto-entry.js';
import {FOREX_AGENT_NAMES} from '../.forex-desk/limit-offline-build/forex/catalog.js';
import {AiBudgetGuard} from '../.forex-desk/limit-offline-build/forex/ai-budget.js';
import {contextFixture,snapshotFixture,ready,reportsFor,sizeArgs,sized,riskRun} from './forex-context-fixture.mjs';
import {paperLimitManager,limitReviewer} from './deepseek-limits.mjs';
import {limitPort} from './deepseek-limit-port.mjs';
import {mkdtempSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';

const startTime = Date.UTC(2026,0,5,12,10);
async function fixture({sell=false,patch={},live=false,review='CANCEL',limitOrders=true,risk=10,other=false,analyzer,bridge,submitLimit}={}) {
  const symbol=bridge?.symbol ?? 'BTCUSDc';
  const p={...ready(symbol,sell?'SELL':'BUY',sell?11:9,sell?12:8),take_profit:[sell?9:11],order_type:'LIMIT',...patch};
  const audit=[],sent=[];
  let now=bridge?.now ?? startTime, bid=10, enabled=false, count=0;
  const controller={version:0,emergencyStop:false,canAutoEntry:()=>enabled,canAutoManage:()=>true,
    setEmergencyStop(on){this.emergencyStop=on;this.version++;if(on) enabled=false;},
    setAutoEntry(on){if (enabled!==on) this.version++; return enabled=on;},
  };
  const budget=new AiBudgetGuard({maxRunsPerDay:15,maxTokensPerDay:10000});
  const mt5=bridge ?? {async callTool(name,args){
    const iso=new Date(now).toISOString();
    switch(name){
      case 'mt5_poll_state':return {symbols:{[symbol]:{ok:true,fee_check:{status:'OK',unit_confirmed:true},h1_valid:true,h1_stale:false,tick_fresh:true,tick_time_utc:iso,problems:[],last_closed_h1_open_utc:'2026-01-05T11:00:00Z'}}};
      case 'mt5_get_market_context':return contextFixture(symbol,now);
      case 'mt5_get_market_snapshot':{
        const s=snapshotFixture(symbol,now);Object.assign(s.tick,{bid,ask:+(bid+0.01).toFixed(2)});return s;
      }
      case 'mt5_get_open_positions':return {account_currency:'VNC',count,positions:count?[{}]:[],unknown_risk_count:0};
      case 'mt5_calculate_position_size':return {...sized(args,now),
        tick:{fresh:true,time_utc:iso,age_seconds:0,bid,ask:+(bid+0.01).toFixed(2)},account_currency:'VNC',equity:1000,balance:1200,existing_known_risk:0,positions_with_unknown_risk:0,
        config:{costs_currency:'VNC',per_trade_risk_pct:0.01,max_total_risk_pct:0.01},
        sizing:{approved:true,volume:0.1,estimated_risk:risk,combined_risk:risk,existing_risk:0,allowed_risk:10}};
      default:throw Error('Unexpected tool '+name);
    }
  }};
  const base={agents:FOREX_AGENT_NAMES,status:'completed',usage:{inputTokens:10,outputTokens:1}};
  const deps={symbols:[symbol],mt5,now:()=>now,limitOrders,analyzeOnStart:true,budget,emit(){},async analyze(prompt,signal,progress,tools){
    await tools.callTool('mt5_calculate_position_size',sizeArgs(p),signal,riskRun,p.proposal_id);
    return {...base,...reportsFor(other?{...p,order_type:'MARKET'}:p),answer:'FINAL_DECISION: '+JSON.stringify(p)};
  }};
  const analyze=analyzer?.(p);
  if (analyze) deps.analyze=analyze;
  const record=e=>audit.push(e.status);
  const desk=live?createLiveAutoDesk(deps,controller,record,async o=>{sent.push(o);return 'REFUSED'},submitLimit).runner:createPaperAutoDesk(deps,controller,bridge?.currency ?? 'VNC',record);
  enabled=true;await desk.pollOnce();await desk.idle();
  const manager=paperLimitManager({desk,controller,mt5,budget,now:()=>now,analyze:analyze ?? (async task=>{
    const nonce=task.match(/MARKER: ([a-f0-9-]+) KEEP/)[1];
    if(review==='revoked')controller.version++;
    return {...base,traderReport:`PLAN: ${nonce} CANCEL`,challenger:{run:riskRun,report:`APPROVE: ${nonce} ${review==='KEEP'?'KEEP':'CANCEL'}`},answer:`DECISION: ${nonce} CANCEL`};
  })});
  return {desk,audit,sent,manager,mt5,controller,move(n){bid=n;return desk.pollOnce()},advance(ms){now+=ms;return desk.pollOnce()},expire(){now+=3_600_000;return desk.pollOnce()},expose(){count=1}};
}
for(const sell of [false,true])test(`${sell?'SELL':'BUY'} LIMIT waits for correct quote then fills once`,async()=>{
  const f=await fixture({sell});assert.equal(f.audit[0],'PAPER_PENDING');
  await f.move(sell?10.99:9);assert.ok(f.desk.pending());assert.equal(f.desk.position(),undefined);
  await f.move(sell?11:8.99);assert.equal(f.desk.pending(),undefined);assert.equal(f.desk.position().price,sell?11:9);
  assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_OPEN']);
});
for(const sell of [false,true])test(`${sell?'SELL':'BUY'} LIMIT without TP waits then fills with null takeProfit and keeps SL`,async()=>{
  const f=await fixture({sell,patch:{take_profit:[]}});assert.equal(f.audit[0],'PAPER_PENDING');
  const order=f.desk.pending();assert.equal(order.stopLoss,sell?12:8);assert.equal(order.takeProfit,null);
  await f.move(sell?10.99:9);assert.ok(f.desk.pending());assert.equal(f.desk.position(),undefined);
  await f.move(sell?11:8.99);assert.equal(f.desk.pending(),undefined);
  const pos=f.desk.position();assert.equal(pos.price,sell?11:9);assert.equal(pos.stopLoss,sell?12:8);assert.equal(pos.takeProfit,null);
  assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_OPEN']);
});
for (const outcome of ['cancel','filled','lost','filled-no-target']) test(`private LIMIT transport: ${outcome}`,async t=>{
  const noTarget=outcome==='filled-no-target';
  const dir=mkdtempSync(join(tmpdir(),'desk-limit-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'pending.json'),lock=join(dir,'lock');
  const calls=[],fills=[];
  const config={file,lock,now:()=>startTime,report(){},journal:{confirm(...a){fills.push(a);}},
    launch(_exe,args,opts){
      const op=args.at(-1),read=op==='--limit-status';
      calls.push(op);
      assert.equal(opts.env.MT5_TRADING_ENABLED,read?'0':'1');
      assert.equal(opts.env.TRADINGAGENTS_MODEL_API_KEY,undefined);
      const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      let request;
      child.stdin.on('data',chunk=>{
        if(!request){
          request=JSON.parse(String(chunk));
          assert.equal(request.created_at_s,startTime/1000);
          if(!read) return child.stdout.write('READY\n');
        }else{
          assert.equal(String(chunk),`COMMIT ${request.cycle}\n`);
          assert.ok(existsSync(lock));
        }
        if(outcome==='lost') return child.stdout.end('UNCERTAIN\n');
        const result={order:7,state:op==='--limit-cancel'?'CANCELED':'PENDING'};
        if (noTarget) assert.equal(request.target,null);
        if(read && (outcome==='filled'||noTarget)) Object.assign(result,{state:'FILLED',fill:{ticket:8,identifier:7,price:9,deal:31}});
        child.stdout.end('LIMIT '+JSON.stringify(result)+'\n');
      });
      return child;
    }};
  const port=limitPort(config);
  const f=await fixture({live:true,submitLimit:port.place,patch:noTarget?{take_profit:[]}:{} });
  assert.deepEqual(f.sent,[]);
  assert.equal(existsSync(lock),outcome==='lost');
  if(outcome==='lost') {
    assert.deepEqual(calls,['--limit-place']);
    assert.equal(f.audit[0],'LIVE_UNCERTAIN');
    assert.equal(f.controller.emergencyStop,true);
    assert.equal(f.controller.canAutoEntry(),false);
    return;
  }
  assert.equal(f.audit[0],'LIVE_CONFIRMED');
  const cycle=f.desk.recentSignals()[0].signal.cycle_id;
  assert.equal(port.receiptFor(cycle),'PENDING');
  assert.equal(port.receiptFor('unrelated'),undefined);
  const restored=limitPort(config);
  assert.equal(restored.pending().expires,startTime+3600000);
  await restored.inspect();
  if(outcome==='cancel') {
    const review=limitReviewer({mode:'LIVE',desk:{pending:restored.pending,pollOnce(){},
      cancelLimit:(cycle,_version,valid)=>restored.cancel(cycle,valid)},
      controller:{version:0,canAutoManage:()=>true},mt5:f.mt5,now:()=>startTime,
      runtime:async()=>({...await import('../.forex-desk/limit-offline-build/forex/market-context.js'),FOREX_AGENT_NAMES}),
      budget:{check:()=>({allowed:true}),record(){}},async analyze(task){
        const id=/MARKER: ([a-f0-9-]+) KEEP/.exec(task)[1];
        return {status:'completed',agents:FOREX_AGENT_NAMES,traderReport:`PLAN: ${id} CANCEL`,
          challenger:{run:riskRun,report:`APPROVE: ${id} CANCEL`},answer:`DECISION: ${id} CANCEL`};
      }});
    assert.equal(await review.poll(),'CANCELED');
    assert.deepEqual(calls,['--limit-place','--limit-status','--limit-cancel']);
  } else {
    assert.equal(fills[0][1].deal,31);
    assert.equal(fills[0][0].take_profit,noTarget?null:11);
    assert.deepEqual(fills[0][2].targets,noTarget?[]:[11]);
    assert.deepEqual(calls,['--limit-place','--limit-status']);
  }
  assert.equal(restored.receiptFor(cycle),outcome==='cancel'?'CANCELED':'FILLED');
  assert.equal(restored.pending(),undefined);
  assert.equal(existsSync(file)||existsSync(lock),false);
});

test('KEEP does not renew the 60-minute deadline',async()=>{
  const f=await fixture({review:'KEEP'});
  const order=f.desk.pending();
  assert.equal(order.expires,startTime+3_600_000);
  await f.advance(1_800_000);
  assert.equal(await f.manager.poll(),'KEEP');
  await f.advance(1_799_999);
  assert.equal(f.desk.pending(),order);
  await f.advance(1);
  assert.equal(f.desk.pending(),undefined);
  assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_EXPIRED']);
});
test('AI can cancel a still pending LIMIT after minute 30 but before minute 60',async()=>{
  const f=await fixture({sell:true});
  await f.advance(45*60_000);
  assert.equal(await f.manager.poll(),'CANCELED');
  await f.move(11);
  assert.equal(f.desk.position(),undefined);
  assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_CANCELED']);
});
test('external position blocks fill',async()=>{const f=await fixture();f.expose();await f.move(8.99);assert.equal(f.audit.at(-1),'PAPER_CANCELED')});
for(const review of ['CANCEL','KEEP','revoked'])test('paper AI consensus: '+review,async()=>{
  const f=await fixture({review});assert.equal(await f.manager.poll(),review==='CANCEL'?'CANCELED':'KEEP');assert.equal(!!f.desk.pending(),review!=='CANCEL');
});
for(const [name,opts,status] of [
  ['wrong side',{patch:{entry:10.01}},'STALE'],['over 1%',{risk:11},'RISK_REJECTED'],
  ['BTC beyond 250',{sell:true,patch:{entry:260.01,stop_loss:265}},'RISK_REJECTED'],
  ['trader mismatch',{other:true},'NOT_READY'],['disabled profile',{limitOrders:false},'NOT_READY'],
  ['no market fallback',{live:true},'LIMIT_ADVISORY'],['legacy order missing type',{patch:{order_type:undefined}},'NOT_READY'],
  ['explicit market',{patch:{order_type:'MARKET',entry:10}},'PAPER_OPEN']
])test(name,async()=>{const f=await fixture(opts);assert.deepEqual(f.sent,[]);assert.equal(f.audit[0],status)});

// Exercise the 8795 scheduler without importing its launcher or updating the live build.
// Keep the hook through the lazy entry-contract import, scoped to this test module instance.
async function offlineAnalyzer(t) {
  const adapter = new URL('./deepseek-live.mjs?paper-limit-test', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === adapter) {
        specifier = specifier.replace('../.forex-desk/deepseek-live-build/', '../.forex-desk/limit-offline-build/');
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  return (await import(adapter)).deskAnalyzer;
}

async function scriptedDesk(t, {sell, veto = sell, bridge, patch, beforeDecision}) {
  // The historical scheduler checks snapshot freshness with Date.now(), not deps.now.
  t.mock.method(Date,'now',() => bridge?.now ?? startTime);
  const deskAnalyzer = await offlineAnalyzer(t);
  const turns = [], instructed = new Set(), votes = [];
  const analyzer = scriptedAnalyzer(deskAnalyzer,{turns,instructed,votes,veto,beforeDecision});
  const f = await fixture({sell,bridge,patch,analyzer});
  return {f, turns, instructed, votes};
}

function scriptedAnalyzer(deskAnalyzer,{turns,instructed = new Set(),votes = [],veto,beforeDecision}) {
  return function analyzer(p) {
      const client = {model:'offline', async *stream({system, messages}) {
        const usage = {inputTokens:1, outputTokens:1};
        const trader = system.includes('You are the Trader Agent');
        const challenger = system.includes('You are the independent Risk Challenger');
        const role = /Marker: (PLAN|APPROVE|DECISION)\./.exec(system)?.[1];
        let text = 'Synthetic analyst report';
        if (role) {
          const nonce = /MARKER: ([a-f0-9-]+) KEEP/.exec(system)?.[1];
          const vote = veto && role === 'APPROVE' ? 'KEEP' : 'CANCEL';
          if (role === 'DECISION') await beforeDecision?.();
          votes.push([role,vote]);
          text = `${role}: ${nonce} ${vote}`;
        } else if (trader || challenger) {
          if (system.includes(limitInstructions)) instructed.add(trader ? 'trader' : 'challenger');
          if (challenger && !messages.some(m => m.role === 'tool')) {
            yield {type:'tool-call',callId:'sizing',name:'mt5_calculate_position_size',
              args:{...sizeArgs(p),proposal_id:p.proposal_id}};
            yield {type:'finish',reason:'tool-calls',usage};
            return;
          }
          text = trader ? reportsFor(p).traderReport : reportsFor(p).challenger.report;
        } else if (system.startsWith('Synthesize')) {
          text = `FINAL_DECISION: ${JSON.stringify(p)}`;
        }
        yield {type:'text',text};
        yield {type:'finish',reason:'stop',usage};
      }};
      const analyze = deskAnalyzer(client,[p.symbol],true);
      return async (...args) => {
        const result = await analyze(...args);
        turns.push(result);
        return result;
      };
  };
}

for (const sell of [false, true]) {
  test(`8 specialists + Main: ${sell ? 'SELL LIMIT veto, then fill' : 'BUY LIMIT unanimous cancellation'}`, async t => {
    const {f,turns,instructed,votes}=await scriptedDesk(t,{sell});
    assert.deepEqual(f.audit,['PAPER_PENDING']);
    assert.deepEqual(instructed,new Set(['trader','challenger']));
    assert.equal(await f.manager.poll(),sell ? 'KEEP' : 'CANCELED');
    assert.equal(turns.length,2);
    for (const turn of turns) {
      assert.equal(turn.status,'completed');
      assert.deepEqual([...turn.agents].sort(),[...FOREX_AGENT_NAMES].sort());
      assert.ok(turn.challenger.run);
      assert.ok(turn.answer.startsWith(turn === turns[0] ? 'FINAL_DECISION:' : 'DECISION:'));
    }
    assert.deepEqual(votes,[['PLAN','CANCEL'],['APPROVE',sell ? 'KEEP' : 'CANCEL'],['DECISION','CANCEL']]);
    await f.move(sell ? 11 : 8.99);
    assert.equal(f.desk.pending(),undefined);
    assert.equal(f.desk.position()?.price,sell ? 11 : undefined);
    assert.deepEqual(f.audit,['PAPER_PENDING',sell ? 'PAPER_OPEN' : 'PAPER_CANCELED']);
  });
}

// Interleave at a specific await, not a timer. Assertions stay outside the
// injected calls because the analysis and preflight paths catch tool failures.
function interceptOnce(f, tool, intercept) {
  const original = f.mt5.callTool;
  f.mt5.callTool = async function(name,...args) {
    if (name !== tool) return original.call(this,name,...args);
    this.callTool = original;
    return intercept(() => original.call(this,name,...args));
  };
}

for (const event of ['fill','expire','disable']) {
  test(`paper race: ${event} while Main is preparing CANCEL`,async t => {
    let interrupted = false;
    const {f,votes,turns} = await scriptedDesk(t,{sell:false,async beforeDecision() {
      if (event === 'fill') await f.move(8.99);
      if (event === 'expire') await f.expire();
      if (event === 'disable') f.desk.setPaperAuto(false);
      interrupted = true;
    }});
    const pending = f.desk.pending();
    assert.ok(pending);
    const review = await f.manager.poll();
    assert.ok(interrupted);
    assert.equal(turns[1].status,'completed');
    assert.deepEqual(votes,[['PLAN','CANCEL'],['APPROVE','CANCEL'],['DECISION','CANCEL']]);
    assert.equal(review,'KEEP'); // late decision ignored, not a new order
    await f.move(8.99);
    assert.equal(f.desk.position()?.cycle,event === 'fill' ? pending.cycle : undefined);
    assert.equal(f.desk.pending(),event === 'disable' ? pending : undefined);
    const terminal = {fill:['PAPER_OPEN'],expire:['PAPER_EXPIRED'],disable:[]};
    assert.deepEqual(f.audit,['PAPER_PENDING',...terminal[event]]);
  });
}

for (const event of ['disable','off-on','exposure','disconnect','stale poll','recovered','fee unavailable','duplicate poll','expire']) {
  test(`paper race: ${event} during SELL sizing`,async () => {
    const f = await fixture({sell:true});
    const pending = f.desk.pending();
    assert.ok(pending);
    let interrupted = false;
    interceptOnce(f,'mt5_calculate_position_size',async reply => {
      const proof = await reply();
      if (event === 'disable' || event === 'off-on') f.desk.setPaperAuto(false);
      if (event === 'off-on') f.desk.setPaperAuto(true);
      if (event === 'exposure') f.expose();
      if (event === 'expire') await f.expire();
      if (event === 'duplicate poll') await f.desk.pollOnce();
      if (['disconnect','stale poll','recovered','fee unavailable'].includes(event)) {
        interceptOnce(f,'mt5_poll_state',async poll => {
          if (event === 'disconnect' || event === 'recovered') throw Error('synthetic outage');
          const state = await poll();
          if (event === 'fee unavailable') state.symbols.BTCUSDc.fee_check.unit_confirmed = false;
          else state.symbols.BTCUSDc.tick_fresh = false;
          return state;
        });
        await f.desk.pollOnce();
        if (event === 'recovered') await f.move(10);
      }
      interrupted = true;
      return proof;
    });
    await f.move(11);
    assert.ok(interrupted);
    const terminal = {'duplicate poll':'PAPER_OPEN',exposure:'PAPER_CANCELED',expire:'PAPER_EXPIRED'}[event];
    assert.deepEqual(f.audit,terminal ? ['PAPER_PENDING',terminal] : ['PAPER_PENDING']);
    assert.equal(f.desk.pending(),terminal ? undefined : pending);
    assert.equal(f.desk.position()?.cycle,event === 'duplicate poll' ? pending.cycle : undefined);
    if (event === 'recovered') {
      await f.desk.pollOnce();
      assert.equal(f.desk.pending(),pending);
      await f.move(11);
      assert.equal(f.desk.position()?.cycle,pending.cycle);
      assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_OPEN']);
    }
  });
}

test('paper: stale tick or failed snapshot cannot fill; fresh quote requires a new check',async () => {
  const f = await fixture();
  const pending = f.desk.pending();
  interceptOnce(f,'mt5_get_market_snapshot',async reply => {
    const snap = await reply();
    snap.tick.time_utc = new Date(startTime - 31000).toISOString();
    return snap;
  });
  await f.move(8.99);
  assert.equal(f.desk.pending(),pending);
  assert.deepEqual(f.audit,['PAPER_PENDING']);
  interceptOnce(f,'mt5_get_market_snapshot',() => { throw Error('synthetic outage'); });
  await f.desk.pollOnce();
  assert.equal(f.desk.pending(),pending);
  assert.equal(f.desk.position(),undefined);
  await f.move(10);
  assert.equal(f.desk.pending(),pending);
  await f.move(8.99);
  assert.deepEqual(f.audit,['PAPER_PENDING','PREFLIGHT_FAILED','PAPER_OPEN']);
});

// One isolated FakeMt5 process per test. Every sizing call uses the actual arguments
// from the Desk and the current fake quote/equity, never a pre-recorded approval.
async function pythonBridge(t, symbol = 'BTCUSDc', scenario = 'weekday') {
  const python = new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python',import.meta.url);
  const script = fileURLToPath(new URL('./limit_fake_bridge.py',import.meta.url));
  const child = spawn(fileURLToPath(python),['-I','-B',script,symbol,scenario],{
    stdio:['pipe','pipe','inherit'],windowsHide:true,timeout:15000,
    env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR},
  });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let failure;
  child.on('error',err => { failure = err; });
  child.stdin.on('error',err => { failure = err; });
  const closed = new Promise(resolve => child.once('close',resolve));
  t.after(async () => {
    child.stdin.end();
    const code = await closed;
    if (failure) throw failure;
    assert.equal(code,0,'FakeMt5 bridge exited abnormally');
  });
  async function receive() {
    const line = await lines.next();
    if (line.done) throw failure ?? Error('FakeMt5 bridge stopped before replying');
    return JSON.parse(line.value);
  }
  const {now,currency} = await receive();
  const market = {bid:90000,equity:10000};
  const proofs = [];
  return {symbol,now,currency,market,proofs,async callTool(name,args) {
    child.stdin.write(JSON.stringify({name,args,...market})+'\n');
    const result = await receive();
    if (name === 'mt5_calculate_position_size') proofs.push(result);
    return result;
  }};
}

test('four concurrent LIMIT signals share one paper account and one reservation', {timeout:12000}, async t => {
  const bridge = await pythonBridge(t,'all');
  t.mock.method(Date,'now',() => bridge.now);
  bridge.market.quotes = {EURUSDc:{bid:1.10},GBPUSDc:{bid:1.27},XAUUSDc:{bid:4000},BTCUSDc:{bid:90000}};
  const plans = [
    ready('EURUSDc','BUY',1.09992,1.09792),ready('GBPUSDc','SELL',1.2702,1.2722),
    ready('XAUUSDc','BUY',3999.25,3989.25),ready('BTCUSDc','SELL',90100,91100),
  ].map((p,i) => ({...p,proposal_id:`p${i+1}`,order_type:'LIMIT',take_profit:[[1.10392,1.2662,4019.25,89100][i]]}));
  const symbols = plans.map(p => p.symbol);
  const turns = [], audit = [], signals = [];
  const analyzePlan = scriptedAnalyzer(await offlineAnalyzer(t),{turns});
  const together = Promise.withResolvers();
  let enabled = false;
  const desk = createPaperAutoDesk({symbols,mt5:bridge,now:()=>bridge.now,limitOrders:true,analyzeOnStart:true,
    budget:new AiBudgetGuard({maxRunsPerDay:15,maxTokensPerDay:10000}),
    emit(event){ if (event.type === 'signal') signals.push(event.signal); },
    async analyze(prompt,...args) {
      const p = plans.find(plan => prompt.startsWith(`Read-only Forex desk run for ${plan.symbol}.`));
      const result = await analyzePlan(p)(prompt,...args);
      if (turns.length === plans.length) together.resolve();
      await together.promise; // release all four analyses in the same event-loop turn
      return result;
    },
  },{version:0,canAutoEntry:()=>enabled,canAutoManage:()=>true},bridge.currency,e=>audit.push(e));
  enabled = true;
  await desk.pollOnce();
  await desk.idle();
  assert.equal(turns.length,4);
  assert.ok(turns.every(turn => turn.status === 'completed' && turn.agents.length === 8));
  assert.deepEqual(signals.map(s=>s.symbol).sort(),[...symbols].sort());
  assert.ok(signals.every(s=>s.final === s.ai.decision && s.ai.order_type === 'LIMIT' && !s.reasons.length));
  assert.equal(audit.filter(e=>e.status === 'PAPER_PENDING').length,1);
  assert.equal(audit.filter(e=>['BUSY','EXPOSURE'].includes(e.status)).length,3);
  const order = desk.pending();
  assert.equal(desk.position(),undefined);
  assert.equal(order.symbol,audit.find(e=>e.status === 'PAPER_PENDING').symbol);
  for (const [symbol,price] of Object.entries({EURUSDc:1.0998,GBPUSDc:1.2702,XAUUSDc:3999,BTCUSDc:90100})) {
    bridge.market.quotes[symbol].bid = price;
  }
  await desk.pollOnce();
  await desk.idle();
  assert.equal(desk.pending(),undefined);
  assert.equal(desk.position()?.cycle,order.cycle);
  assert.equal(desk.position()?.symbol,order.symbol);
  assert.equal(audit.filter(e=>e.status === 'PAPER_OPEN').length,1);
});

for (const sell of [false,true]) {
  test(`gold ${sell ? 'SELL' : 'BUY'} LIMIT: $1 boundary and 25-point spread`,async t => {
    const bridge = await pythonBridge(t,'XAUUSDc');
    bridge.market.bid = 4000;
    const entry = sell ? 4001 : 3999.25;
    const patch = {entry,stop_loss:entry+(sell ? 10 : -10),take_profit:[entry+(sell ? -20 : 20)]};
    const {f,turns} = await scriptedDesk(t,{sell,bridge,patch,veto:true});
    assert.deepEqual(f.audit,['PAPER_PENDING']);
    assert.equal(await f.manager.poll(),'KEEP');
    assert.deepEqual(turns.map(turn => turn.agents.length),[8,8]);
    const touch = sell ? entry : entry-0.25;
    bridge.market.bid = touch + (sell ? -0.01 : 0.01);
    await f.desk.pollOnce();
    assert.equal(f.desk.pending()?.price,entry);
    bridge.market.bid = touch;
    await f.desk.pollOnce();
    assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_OPEN']);
    const proof = bridge.proofs.at(-1);
    assert.equal(proof.tick[sell ? 'bid' : 'ask'],entry);
    assert.equal(f.desk.position().volume,proof.volume);
    assert.ok(proof.sizing.estimated_risk <= proof.equity*0.01);
  });
}

test('gold: $1.01 is outside the gold limit, not the BTC limit',async t => {
  const bridge = await pythonBridge(t,'XAUUSDc');
  bridge.market.bid = 4000;
  const {f} = await scriptedDesk(t,{sell:true,bridge,patch:{entry:4001.01,stop_loss:4011,take_profit:[3981]}});
  assert.equal(bridge.proofs[0].checks.find(c => c.check === 'entry_near_market').passed,false);
  assert.deepEqual(f.audit,['NOT_READY']);
  assert.equal(f.desk.pending(),undefined);
});

for (const [symbol,bid] of [['EURUSDc',1.1],['GBPUSDc',1.27]]) {
  for (const [phase,wide] of [['first_tick',false],['after_h1',false],['after_h4',true],['after_h4',false]]) {
    test(`reopen ${symbol}: ${phase}${wide ? ' wide spread' : ''}`,async t => {
      const bridge = await pythonBridge(t,symbol,phase);
      bridge.market.bid = bid;
      if (wide) bridge.market.spread_points = 100;
      const snap = await bridge.callTool('mt5_get_market_snapshot',{symbol});
      assert.equal(snap.tick.fresh,true);
      assert.equal(snap.timeframes.H4.quality.stale,phase !== 'after_h4');
      assert.equal(snap.timeframes.H1.quality.stale,phase === 'first_tick');
      const patch = {entry:bid-0.00008,stop_loss:bid-0.00208,take_profit:[bid+0.004]};
      const {f,turns} = await scriptedDesk(t,{bridge,patch,sell:false});
      if (phase !== 'after_h4' || wide) {
        if (wide) assert.ok(snap.tick.spread_points > snap.limits_points.max_spread);
        assert.equal(snap.analysis_allowed,false);
        assert.equal(turns.length,0);
        assert.equal(bridge.proofs.length,0);
        assert.equal(f.desk.pending(),undefined);
        assert.equal(f.desk.position(),undefined);
        return;
      }
      assert.ok(snap.timeframes.H1.quality.weekend_gaps > 0);
      const rows = snap.timeframes.H1.rows;
      assert.ok(rows.some((row,i) => i && row[1]-rows[i-1][4] > 0.00299));
      assert.equal(snap.analysis_allowed,true);
      assert.equal(turns[0].agents.length,8);
      assert.deepEqual(f.audit,['PAPER_PENDING']);
      assert.equal(f.desk.pending().symbol,symbol);
    });
  }
  for (const sell of [false,true]) {
    test(`Forex ${symbol} ${sell ? 'SELL' : 'BUY'} LIMIT: wait for 5-digit quote and fill`, async t => {
      const bridge = await pythonBridge(t,symbol);
      bridge.market.bid = bid;
      const price = n => Number(n.toFixed(5));
      const sign = sell ? -1 : 1;
      const entry = price(bid + (sell ? 0 : 0.00012) - sign * 0.00020);
      const patch = {entry,stop_loss:price(entry-sign*0.002),take_profit:[price(entry+sign*0.004)]};
      const {f,turns} = await scriptedDesk(t,{sell,bridge,patch,veto:true});
      assert.deepEqual(f.audit,['PAPER_PENDING']);
      assert.equal(await f.manager.poll(),'KEEP');
      assert.deepEqual(turns.map(turn => turn.agents.length),[8,8]);
      const touch = price(entry - (sell ? 0 : 0.00012));
      bridge.market.bid = price(touch + sign * 0.00001);
      await f.desk.pollOnce();
      assert.equal(f.desk.pending()?.price,entry);
      bridge.market.bid = touch;
      await f.desk.pollOnce();
      assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_OPEN']);
      assert.equal(f.desk.position().symbol,symbol);
      assert.equal(f.desk.position().price,entry);
      const proof = bridge.proofs.at(-1);
      assert.equal(proof.tick[sell ? 'bid' : 'ask'],entry);
      assert.ok(proof.sizing.estimated_risk <= proof.equity*0.01);
    });
  }
  test(`Forex ${symbol}: reject entry 31 points away despite BTC override`,async t => {
    const bridge = await pythonBridge(t,symbol);
    bridge.market.bid = bid;
    const patch = {entry:Number((bid+0.00031).toFixed(5)), stop_loss:bid+0.002, take_profit:[bid-0.004]};
    const {f} = await scriptedDesk(t,{sell:true,bridge,patch});
    assert.equal(bridge.proofs[0].checks.find(c => c.check === 'entry_near_market').passed,false);
    assert.deepEqual(f.audit,['NOT_READY']);
    assert.equal(f.desk.pending(),undefined);
  });
}

for (const sell of [false,true]) {
  const side = sell ? 'SELL' : 'BUY';
  const sign = sell ? -1 : 1;
  const quote = sell ? 90000 : 90020;
  const plan = distance => {
    const entry = quote - sign * distance;
    return {entry,stop_loss:entry - sign * 1000,take_profit:[entry + sign * 2000]};
  };
  for (const cutEquity of [false,true]) {
    test(`FakeMt5 + Python + 8 specialists + Main: ${side} LIMIT at $250, ${cutEquity ? 'equity drop cancels' : 'fill once'}`,async t => {
      const bridge = await pythonBridge(t);
      const patch = plan(250);
      const {f,turns,votes} = await scriptedDesk(t,{sell,bridge,patch,veto:true});
      assert.deepEqual(f.audit,['PAPER_PENDING']);
      const order = f.desk.pending();
      assert.equal(order.price,patch.entry);
      assert.equal(order.side,side.toLowerCase());
      assert.ok(bridge.proofs.length >= 2); // Challenger and independent preflight
      for (const r of bridge.proofs) {
        assert.equal(r.decision,'RISK_APPROVED');
        assert.equal(r.entry_price,order.price);
        assert.equal(r.volume,order.volume);
        assert.ok(r.sizing.estimated_risk > 0 && r.sizing.estimated_risk <= Math.min(r.balance,r.equity)*0.01);
      }
      assert.equal(await f.manager.poll(),'KEEP');
      assert.deepEqual(votes,[['PLAN','CANCEL'],['APPROVE','KEEP'],['DECISION','CANCEL']]);
      assert.equal(turns.length,2);
      for (const turn of turns) {
        assert.equal(turn.status,'completed');
        assert.deepEqual([...turn.agents].sort(),[...FOREX_AGENT_NAMES].sort());
      }
      const count = bridge.proofs.length;
      const touchBid = sell ? order.price : order.price - 20;
      bridge.market.bid = touchBid + sign * 0.01;
      await f.desk.pollOnce();
      assert.equal(f.desk.pending(),order);
      assert.equal(bridge.proofs.length,count);
      if (cutEquity) bridge.market.equity = 5000;
      bridge.market.bid = touchBid;
      await f.desk.pollOnce();
      await f.desk.pollOnce();
      assert.equal(bridge.proofs.length,count+1);
      const final = bridge.proofs.at(-1);
      assert.equal(final.tick[sell ? 'bid' : 'ask'],order.price);
      assert.equal(final.equity,bridge.market.equity);
      assert.equal(final.decision,'RISK_APPROVED');
      assert.ok(final.sizing.estimated_risk <= final.equity*0.01);
      assert.equal(f.desk.pending(),undefined);
      if (cutEquity) {
        assert.ok(final.volume < order.volume);
        assert.equal(f.desk.position(),undefined);
        assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_CANCELED']);
      } else {
        assert.equal(f.desk.position().mode,'PAPER');
        assert.equal(f.desk.position().price,order.price);
        assert.equal(f.desk.position().volume,order.volume);
        assert.deepEqual(f.audit,['PAPER_PENDING','PAPER_OPEN']);
      }
    });
  }
  for (const [scenario, move, spread, expected] of [
    ['bounce during sizing', -1, 20, 'pending'],
    ['bounce after sizing', -1, 20, 'pending'],
    ['gap through stop', 1001, 20, 'canceled'],
    ['gap beyond cap', 250.01, 20, 'canceled'],
    ['gap at cap', 250, 20, 'open'],
    ['spread now above sized cost', 0, 40, 'pending'],
    ['spread above broker limit', 0, 51, 'pending'],
  ]) {
    test(`volatile BTC ${side}: ${scenario}`, async t => {
      const bridge = await pythonBridge(t);
      const patch = plan(100);
      const {f} = await scriptedDesk(t,{sell,bridge,patch});
      const order = f.desk.pending();
      assert.equal(order.price,patch.entry);
      const touch = order.price - (sell ? 0 : 20);
      bridge.market.bid = touch;
      const before = bridge.proofs.length;
      const changeQuote = () => {
        bridge.market.spread_points = spread * 100;
        bridge.market.bid = order.price - sign * move - (sell ? 0 : spread);
      };
      interceptOnce(f,'mt5_calculate_position_size',async reply => {
        if (scenario === 'bounce during sizing') changeQuote();
        const proof = await reply();
        if (scenario !== 'bounce during sizing') changeQuote();
        return proof;
      });
      await f.desk.pollOnce();
      assert.equal(bridge.proofs.length,before+1);
      assert.equal(bridge.proofs.at(-1).decision,'RISK_APPROVED');
      assert.equal(f.desk.position()?.price, expected === 'open' ? order.price : undefined);
      assert.equal(f.desk.pending(), expected === 'pending' ? order : undefined);
      if (expected === 'pending') {
        assert.ok(!f.audit.includes('PAPER_OPEN'));
        bridge.market.bid = touch;
        bridge.market.spread_points = 2000;
        await f.desk.pollOnce();
        assert.equal(bridge.proofs.length,before+2);
        assert.equal(f.desk.position()?.cycle,order.cycle);
      } else {
        assert.deepEqual(f.audit,['PAPER_PENDING',expected === 'open' ? 'PAPER_OPEN' : 'PAPER_CANCELED']);
      }
    });
  }
  test(`FakeMt5 + Python: ${side} LIMIT at $250.01 blocked despite scripted AI approval`,async t => {
    const bridge = await pythonBridge(t);
    const {f,turns} = await scriptedDesk(t,{sell,bridge,patch:plan(250.01)});
    assert.equal(turns[0].status,'completed');
    assert.match(turns[0].challenger.report,/APPROVED/);
    assert.equal(bridge.proofs[0].decision,'HOLD');
    assert.equal(bridge.proofs[0].checks.find(c => c.check === 'entry_near_market').passed,false);
    assert.deepEqual(f.audit,['NOT_READY']);
    assert.equal(f.desk.pending(),undefined);
    assert.equal(f.desk.position(),undefined);
  });
}
