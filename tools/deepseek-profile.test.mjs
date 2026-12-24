// Offline: tsc -p tsconfig.build.json --outDir .forex-desk/eth-check-build --noEmitOnError
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {formatDeskEvent,liveAnalysis,tradingSymbols} from './deepseek-profile.mjs';
import {dailyCountLimit,AiBudgetGuard} from '../.forex-desk/eth-check-build/forex/ai-budget.js';
import {createLiveAutoDesk} from '../.forex-desk/eth-check-build/forex/auto-entry.js';
import {Mt5McpClient} from '../.forex-desk/eth-check-build/forex/mt5-mcp-client.js';
import {FOREX_AGENT_NAMES} from '../.forex-desk/eth-check-build/forex/catalog.js';
import {contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized} from './forex-context-fixture.mjs';

import {BalancedAnalysisGate} from '../.forex-desk/eth-check-build/forex/balanced-policy.js';

const eth='ETHUSDc';
const profile=liveAnalysis(dailyCountLimit('unlimited'));
// Keep ETH-specific recovery and execution coverage on a separate mock roster.
const setupWithEth = options => setup({...options,symbols:[...tradingSymbols]});
function setup({symbols=profile.symbols,delay=false,missing=false,buy=false,auto=true,risk=10,exposed=false,holdFirst,breakout=false,lagOnce=false}={}) {
  let now=Date.UTC(2026,0,6,1),armed=false,reads=0;
  const events=[],audit=[],orders=[];
  const mt5={async callTool(name,args){
    const iso=t=>new Date(t).toISOString();
    if(name==='mt5_poll_state') return {symbols:Object.fromEntries(args.symbols.map(s=>[s,
      missing && s===eth ? {ok:false,error:'unknown symbol'} : {ok:true,tick_fresh:true,tick_time_utc:iso(now),problems:[],h1_valid:true,h1_stale:false,
        ...(breakout ? {bid:12,last_closed_h1_high:11,last_closed_h1_low:9} : {}),
        last_closed_h1_open_utc:iso(now-now%3600000-3600000),fee_check:{status:'OK',unit_confirmed:true}}]))};
    if(name==='mt5_get_market_context') {
      if(delay && args.symbol===eth && ++reads===1) now+=31_000;
      const context=contextFixture(args.symbol,now);
      if(lagOnce && args.symbol===eth){
        lagOnce=false;
        context.regime.H1.as_of_utc=iso(now-3600000);
      }
      return context;
    }
    if (buy && name==='mt5_get_market_snapshot') return snapshotFixture(args.symbol,now);
    if (buy && name==='mt5_get_open_positions') return {count:exposed?1:0,positions:exposed?[{}]:[],account_currency:'VNC',unknown_risk_count:0};
    if (buy && name==='mt5_calculate_position_size') return {...sized(args,now),account_currency:'VNC',equity:1000,balance:1200,
      existing_known_risk:0,positions_with_unknown_risk:0,config:{costs_currency:'VNC',per_trade_risk_pct:0.01,max_total_risk_pct:0.01},
      sizing:{approved:true,volume:0.1,estimated_risk:risk,combined_risk:risk,existing_risk:0,allowed_risk:10}};
    throw Error('unexpected tool');
  }};
  const controller={version:0,canAutoEntry:()=>armed};
  const port=kind=>async(order,authorized)=>{orders.push({kind,order,authorized:authorized()});return 'CONFIRMED';};
  const {runner}=createLiveAutoDesk({...profile,symbols,mt5,limitOrders:true,now:()=>now,allowDataRecovery:()=>true,
    emit:e=>events.push(e),budget:new AiBudgetGuard({maxRunsPerDay:Infinity,maxTokensPerDay:Infinity}),
    async analyze(prompt,signal,progress,tools){
      const symbol=/desk run for (\w+)\./.exec(prompt)[1];
      if(holdFirst && symbol===eth){const first=holdFirst;holdFirst=null;await first();}
      if(buy && symbol===eth){
        const p={...ready(symbol),order_type:buy,take_profit:[12]};
        await tools.callTool('mt5_calculate_position_size',sizeArgs(p),signal,riskRun,p.proposal_id);
        return {...reportsFor(p),agents:FOREX_AGENT_NAMES,status:'completed',usage:{inputTokens:2,outputTokens:1},
          answer:`FINAL_DECISION: ${JSON.stringify(p)}`};
      }
      return {agents:FOREX_AGENT_NAMES,status:'completed',usage:{inputTokens:2,outputTokens:1},
        answer:`FINAL_DECISION: ${JSON.stringify({symbol,decision:'HOLD'})}`};
    }},controller,e=>audit.push(e),port('MARKET'),port('LIMIT'));
  armed=auto;
  const step = async (ms=0) => {now+=ms;await runner.pollOnce();};
  return {events,audit,runner,orders,step,async poll(ms=0){await step(ms);await runner.idle();}};
}

test('H1 synchronization preserves setup cooldown, valid bar order, UTC cap and default policy',()=>{
  const gate=new BalancedAnalysisGate(liveAnalysis(2).gate);
  const legacy=new BalancedAnalysisGate();
  const input=(hour,minute,setupFingerprint='')=>({
    closedH1CandleTime:new Date(Date.UTC(2026,0,6,hour)).toISOString(),
    nowMs:Date.UTC(2026,0,6,18,minute),setupFingerprint,
  });
  for(const g of [gate,legacy])assert.equal(g.shouldAnalyze(input(17,30)).analyze,true);
  assert.equal(gate.shouldAnalyze(input(17,31,'above')).reason,'cooldown');
  assert.equal(gate.shouldAnalyze(input(18,59)).reason,'invalid-candle-time');
  assert.equal(gate.shouldAnalyze(input(16,59,'below')).reason,'invalid-candle-time');
  assert.equal(legacy.shouldAnalyze(input(18,60)).reason,'cooldown');
  assert.equal(gate.shouldAnalyze(input(18,60)).reason,'new-h1-candle');
  const same=input(18,61);
  same.closedH1CandleTime=same.closedH1CandleTime.replace('.000Z','Z');
  assert.equal(gate.shouldAnalyze(same).reason,'no-new-information');
  assert.equal(gate.shouldAnalyze(input(19,120)).reason,'daily-call-limit');
  assert.equal(gate.shouldAnalyze(input(23,360)).callsToday,1);
});
const startsFor=(f,s)=>f.events.filter(e=>e.type==='analysis-started'&&e.symbol===s);
test('EUR/GBP/gold/BTC: manual requests respect the roster without moving the next H1 close',async()=>{
  const f=setup({breakout:true,auto:false});
  await f.poll(); // first valid poll sets the baseline
  await f.poll(30*60000);
  await f.poll(15*60000);
  for(const symbol of [eth]){
    const result=f.runner.analyzeNow({symbol});
    assert.equal(result.started,false);
    assert.match(result.reason,/không có trong cấu hình/);
    assert.equal(startsFor(f,symbol).length,0);
  }
  assert.deepEqual(f.runner.analyzeNow({all:true}).symbols,['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc']);
  await f.runner.idle();
  await f.poll(15*60000+7000); // first valid poll after 02:00, not 02:30
  await f.poll(10000);
  for(const s of profile.symbols){
    const starts=startsFor(f,s);
    assert.equal(starts.length,3,s);
    assert.equal(starts[0].at,'2026-01-06T01:30:00.000Z');
    assert.equal(starts.at(-1).at,'2026-01-06T02:00:07.000Z');
    assert.match(starts.at(-1).trigger,/new closed H1 candle/);
    const m=f.runner.analysisStatus().find(m=>m.symbol===s);
    assert.equal(m.analyzedH1Close,'2026-01-06T02:00:00.000Z');
    assert.equal(m.nextH1Close,'2026-01-06T03:00:00.000Z');
  }
  assert.equal(f.orders.length,0);
});
test('poll and context must agree on H1 before AI; recovery runs only once',async()=>{
  const f=setupWithEth({auto:false,lagOnce:true});
  await f.poll();await f.poll(3600000);
  assert.equal(startsFor(f,eth).length,0);
  assert.ok(f.events.some(e=>e.symbol===eth && e.type==='recovery' && e.reason==='queued'));
  await f.poll(10000);await f.poll(10000);
  assert.equal(startsFor(f,eth).length,1);
  assert.match(startsFor(f,eth)[0].trigger,/fresh analysis after data recovery/);
});
test('a busy symbol picks up the newest close once on the next poll, without overlap',async()=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const f=setupWithEth({auto:false,holdFirst:()=>{entered.resolve();return release.promise;}});
  await f.poll();await f.step(90*60000);await entered.promise;
  await f.step(30*60000);
  assert.equal(startsFor(f,eth).length,1);
  release.resolve();await f.runner.idle();await f.poll(10000);await f.poll(10000);
  assert.equal(startsFor(f,eth).length,2);
  assert.equal(startsFor(f,eth)[1].at,'2026-01-06T03:00:10.000Z');
});

test('EUR/GBP/gold/BTC run on eight consecutive H1 closes; no sixth-run cap',async()=>{
  const f=setup();await f.poll();
  assert.equal(f.audit.length,0);
  for(let i=0;i<8;i++){await f.poll(3600000);await f.poll();}
  assert.deepEqual(f.runner.analysisStatus().map(m=>m.symbol),['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc']);
  for(const s of tradingSymbols){
    assert.equal(startsFor(f,s).length,['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'].includes(s)?8:0,s);
  }
  assert.equal(f.events.some(e=>e.reason==='daily-call-limit'),false);
  const signals=f.events.filter(e=>e.type==='signal');
  assert.equal(signals.length,32);
  assert.ok(signals.every(e=>!e.signal.watchOnly&&e.signal.agentsConsulted.length===8));
  assert.equal(f.runner.analysisStatus().some(m=>m.watchOnly),false);
  assert.equal(f.orders.length,0);
});
for(const buy of ['MARKET','LIMIT']) {
  for(const [opts,status] of [[{},'LIVE_CONFIRMED'],[{auto:false},'DISABLED'],[{risk:11},'RISK_REJECTED'],[{exposed:true},'EXPOSURE']]) {
    test(`ETH ${buy} mock port: ${status}`,async()=>{
      const f=setupWithEth({buy,...opts});await f.poll();await f.poll(3600000);
      assert.equal(f.audit.find(e=>e.symbol===eth).status,status);
      assert.deepEqual(f.orders.map(({kind,order,authorized})=>[kind,order.symbol,order.volume,order.stop_loss,order.take_profit,authorized]),
        status==='LIVE_CONFIRMED'?[[buy,eth,0.1,9,12,true]]:[]);
    });
  }
}
test('unsupported ETH does not stop the original markets',async()=>{
  const f=setupWithEth({missing:true});await f.poll();await f.poll(3600000);
  assert.deepEqual(f.audit.map(e=>e.symbol).sort(),tradingSymbols.filter(s=>s!==eth).sort());
  assert.match(f.runner.analysisStatus().find(m=>m.symbol===eth).dataIssue,/DATA_HOLD/);
});
for(const ms of [120000,181000])test(`stale poll before AI: bounded fresh retry after ${ms} ms`,async()=>{
  const f=setupWithEth({delay:true});await f.poll();await f.poll(3600000);
  assert.ok(f.events.some(e=>e.type==='recovery'&&e.symbol===eth&&e.reason==='queued'));
  await f.poll(ms);await f.poll(10000);
  assert.equal(f.audit.filter(e=>e.symbol===eth).length,ms<180000?1:0);
  if(ms>180000)assert.ok(f.events.some(e=>e.type==='recovery'&&e.reason==='expired'));
});
test('mock read bridge sees the five-symbol roster but stays read-only',async t=>{
  const old=process.env.MT5_ALLOWED_SYMBOLS;
  t.after(()=>{if(old===undefined)delete process.env.MT5_ALLOWED_SYMBOLS;else process.env.MT5_ALLOWED_SYMBOLS=old;});
  process.env.MT5_ALLOWED_SYMBOLS=tradingSymbols.join(',');
  const mock=`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method}=JSON.parse(line);if(id===undefined)return;
    const result=method==='initialize'?{protocolVersion:'2024-11-05'}:{structuredContent:{symbols:process.env.MT5_ALLOWED_SYMBOLS,trading:process.env.MT5_TRADING_ENABLED}};
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));});`;
  const client=new Mt5McpClient({command:process.execPath,args:['-e',mock],requestTimeoutMs:3000});
  try {assert.deepEqual(await client.callTool('mt5_health_check',{}),{symbols:'EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc,ETHUSDc',trading:'0'});}
  finally {client.close();}
  assert.equal(process.env.MT5_ALLOWED_SYMBOLS,tradingSymbols.join(','));
});
test('diagnostics identify holds and skips without leaking upstream text',()=>{
  assert.equal(formatDeskEvent({type:'poll'}),null);
  assert.equal(formatDeskEvent({type:'error',message:'ETHUSDc analysis failed: 429 private'}),'error ETHUSDc RATE_LIMIT');
  assert.equal(formatDeskEvent({type:'data-hold',symbol:eth,reasons:['private FUTURE_TICK']}),'data-hold ETHUSDc FUTURE_TICK');
  assert.equal(formatDeskEvent({type:'gate-skip',symbol:eth,reason:'cooldown'}),'gate-skip ETHUSDc cooldown');
});
