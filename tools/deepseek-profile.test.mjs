// Offline: tsc -p tsconfig.build.json --outDir .forex-desk/eth-check-build --noEmitOnError
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {formatDeskEvent,liveAnalysis,tradingSymbols} from './deepseek-profile.mjs';
import {dailyCountLimit,AiBudgetGuard} from '../.forex-desk/eth-check-build/forex/ai-budget.js';
import {createLiveAutoDesk} from '../.forex-desk/eth-check-build/forex/auto-entry.js';
import {Mt5McpClient} from '../.forex-desk/eth-check-build/forex/mt5-mcp-client.js';
import {FOREX_AGENT_NAMES} from '../.forex-desk/eth-check-build/forex/catalog.js';
import {contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized} from './forex-context-fixture.mjs';

const eth='ETHUSDc';
const profile=liveAnalysis(dailyCountLimit('unlimited'));
function setup({delay=false,missing=false,buy=false,auto=true,risk=10,exposed=false}={}) {
  let now=Date.UTC(2026,0,6,1),armed=false,reads=0;
  const events=[],audit=[],orders=[];
  const mt5={async callTool(name,args){
    const iso=t=>new Date(t).toISOString();
    if(name==='mt5_poll_state') return {symbols:Object.fromEntries(args.symbols.map(s=>[s,
      missing && s===eth ? {ok:false,error:'unknown symbol'} : {ok:true,tick_fresh:true,tick_time_utc:iso(now),problems:[],h1_valid:true,h1_stale:false,
        last_closed_h1_open_utc:iso(now-now%3600000-3600000),fee_check:{status:'OK',unit_confirmed:true}}]))};
    if(name==='mt5_get_market_context') {
      if(delay && args.symbol===eth && ++reads===1) now+=31_000;
      return contextFixture(args.symbol,now);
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
  const {runner}=createLiveAutoDesk({...profile,mt5,limitOrders:true,now:()=>now,allowDataRecovery:()=>true,
    emit:e=>events.push(e),budget:new AiBudgetGuard({maxRunsPerDay:Infinity,maxTokensPerDay:Infinity}),
    async analyze(prompt,signal,progress,tools){
      const symbol=/desk run for (\w+)\./.exec(prompt)[1];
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
  return {events,audit,runner,orders,async poll(ms=0){now+=ms;await runner.pollOnce();await runner.idle();}};
}

test('all five symbols run on eight consecutive H1 closes in one UTC day; no sixth-run cap',async()=>{
  const f=setup();await f.poll();
  assert.equal(f.audit.length,0);
  for(let i=0;i<8;i++){await f.poll(3600000);await f.poll();}
  assert.equal(profile.symbols.length,5);
  for(const s of profile.symbols){
    const starts=f.events.filter(e=>e.type==='analysis-started'&&e.symbol===s);
    assert.equal(starts.length,8,s);
  }
  assert.equal(f.events.some(e=>e.reason==='daily-call-limit'),false);
  const signals=f.events.filter(e=>e.type==='signal'&&e.signal.symbol===eth);
  assert.equal(signals.length,8);
  assert.ok(signals.every(e=>!e.signal.watchOnly&&e.signal.agentsConsulted.length===8));
  assert.deepEqual(profile.symbols,tradingSymbols);
  assert.equal(f.runner.analysisStatus().some(m=>m.watchOnly),false);
  assert.equal(f.orders.length,0);
});
for(const buy of ['MARKET','LIMIT']) {
  for(const [opts,status] of [[{},'LIVE_CONFIRMED'],[{auto:false},'DISABLED'],[{risk:11},'RISK_REJECTED'],[{exposed:true},'EXPOSURE']]) {
    test(`ETH ${buy} mock port: ${status}`,async()=>{
      const f=setup({buy,...opts});await f.poll();await f.poll(3600000);
      assert.equal(f.audit.find(e=>e.symbol===eth).status,status);
      assert.deepEqual(f.orders.map(({kind,order,authorized})=>[kind,order.symbol,order.volume,order.stop_loss,order.take_profit,authorized]),
        status==='LIVE_CONFIRMED'?[[buy,eth,0.1,9,12,true]]:[]);
    });
  }
}
test('unsupported ETH does not stop the original markets',async()=>{
  const f=setup({missing:true});await f.poll();await f.poll(3600000);
  assert.deepEqual(f.audit.map(e=>e.symbol).sort(),tradingSymbols.filter(s=>s!==eth).sort());
  assert.match(f.runner.analysisStatus().find(m=>m.symbol===eth).dataIssue,/DATA_HOLD/);
});
for(const ms of [120000,181000])test(`stale poll before AI: bounded fresh retry after ${ms} ms`,async()=>{
  const f=setup({delay:true});await f.poll();await f.poll(3600000);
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
  try {assert.deepEqual(await client.callTool('mt5_health_check',{}),{symbols:profile.symbols.join(','),trading:'0'});}
  finally {client.close();}
  assert.equal(process.env.MT5_ALLOWED_SYMBOLS,tradingSymbols.join(','));
});
test('diagnostics identify holds and skips without leaking upstream text',()=>{
  assert.equal(formatDeskEvent({type:'poll'}),null);
  assert.equal(formatDeskEvent({type:'error',message:'ETHUSDc analysis failed: 429 private'}),'error ETHUSDc RATE_LIMIT');
  assert.equal(formatDeskEvent({type:'data-hold',symbol:eth,reasons:['private FUTURE_TICK']}),'data-hold ETHUSDc FUTURE_TICK');
  assert.equal(formatDeskEvent({type:'gate-skip',symbol:eth,reason:'cooldown'}),'gate-skip ETHUSDc cooldown');
});
