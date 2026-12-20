// Entirely offline. No live entry point, transport, password, bridge, or persisted Desk state.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { model, fingerprint } from './astra-phase2-budget.mjs';
import { openCycle, verifyTerms, feeds } from './full-astra-ledger.mjs';
import { runOnce } from './full-astra-cycle.mjs';
import { contextFixture, snapshotFixture, ready, reportsFor, sized } from './forex-context-fixture.mjs';
import { AiBudgetGuard } from '../.forex-desk/full-astra-offline-build/forex/ai-budget.js';
import { FOREX_AGENT_NAMES as names } from '../.forex-desk/full-astra-offline-build/forex/catalog.js';
import { AutoTradingController } from '../.forex-desk/full-astra-offline-build/forex/auto-controller.js';
import { ExecutionGateway } from '../.forex-desk/full-astra-offline-build/forex/execution-gateway.js';
import { DESK_MAGIC, OrderQueue } from '../.forex-desk/full-astra-offline-build/forex/order-queue.js';
import { PositionManager } from '../.forex-desk/full-astra-offline-build/forex/position-manager.js';
import { AuditLog } from '../.forex-desk/full-astra-offline-build/forex/audit-log.js';
const symbol = 'EURUSDc', server = 'test', day = 86400000;
const digest = text => createHash('sha256').update(text).digest('hex');
function policy() {
  const quotes = ['calendar','cot','metadata','main',...names,names[7],'main'].map((role,i)=>({role,
    tariffCeilingsVerified:true,extraMicroVnd:0,url:feeds.get(role),digest:fingerprint(role,undefined),
    maxInput:9000,maxWireBytes:90000,maxOutputIncludingReasoning:[3,11].includes(i)?256:768,
    maxCacheRead:0,maxCacheWrite:0,coversAllBodiesWithinBytes:true,rates:{input:1,output:1,cacheRead:1,cacheWrite:1}}));
  return {scope:'full-astra-once-v1',model,symbol,currency:'VND',capMicroVnd:500000000,
    billing:'cache-subsets-reasoning-included',validUntilMs:Date.now()+60000,quotes};
}
function setup(t,exchange,payAsYouGo=false) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(),'fx-once-')));
  const terms = JSON.stringify(policy());
  const events = [];
  const options = {directory,terms,pin:digest(terms),symbol,signal:new AbortController().signal,tokenLimit:200000,
    payAsYouGo,notify:(role,status,stats,detail)=>events.push({role,status,stats,detail}),exchange};
  const session = openCycle(options);
  t.after(()=>{session.close();rmSync(directory,{recursive:true,force:true});});
  return {session,options,events};
}
test('no default approval, no cap increase, expiry, unverified or underfunded envelope',()=>{
  const terms = JSON.stringify(policy());
  assert.throws(()=>verifyTerms(terms,null,symbol));
  assert.throws(()=>verifyTerms(terms,digest(terms),'BTCUSDc'));
  for (const patch of [{capMicroVnd:500000001},{capMicroVnd:1},{validUntilMs:1},{model:'fallback'}]) {
    const text = JSON.stringify({...policy(),...patch});
    assert.throws(()=>verifyTerms(text,digest(text),symbol));
  }
  const p = policy(); p.quotes[5].coversAllBodiesWithinBytes = false;
  const text = JSON.stringify(p);
  assert.throws(()=>verifyTerms(text,digest(text),symbol));
});
test('cap boundary: 500 VND accepted only with matching pin',()=>{
  const text = JSON.stringify({...policy(),capMicroVnd:500000000});
  const pin = digest(text);
  assert.doesNotThrow(()=>verifyTerms(text,pin,symbol));
  assert.throws(()=>verifyTerms(text,null,symbol));
  assert.throws(()=>verifyTerms(' '+text,pin,symbol));
  assert.throws(()=>verifyTerms(text+'\n',pin,symbol));
  const mid = Math.floor(text.length/2);
  assert.throws(()=>verifyTerms(text.slice(0,mid)+(text[mid]==='x'?'y':'x')+text.slice(mid+1),pin,symbol));
});
test('committed before exchange, timeout burns the slot, no retry or reopening',async t=>{
  let calls = 0;
  const {session,options} = setup(t,async ()=>{
    calls++; assert.equal(session.totals().pending,1); throw Error('timeout');
  });
  await assert.rejects(session.send('calendar'),/timeout/);
  await assert.rejects(session.send('calendar'),/STOPPED/);
  assert.throws(()=>openCycle(options),/EEXIST/);
  assert.equal(calls,1);
});
function bridge(mode) {
  let sizes = 0, polls = 0;
  const account = {account_type:'real',server,currency:'VNC',balance:100,equity:100};
  const fee_check = {status:'OK',unit_confirmed:true};
  return {counts:()=>[polls,sizes],async callTool(name,args) {
    const now = Date.now(), at = new Date(now).toISOString();
    const ctx = contextFixture(symbol,now);
    function rows(tf) {
      const period = {H4:14400000,H1:3600000,M15:900000}[tf];
      return Array.from({length:300},(_,j)=>[new Date(Date.parse(ctx.regime[tf].as_of_utc)-(300-j)*period).toISOString(),10,11,9,10+Math.sin(j)*0.3]);
    }
    switch (name) {
      case 'mt5_health_check':return {connected:true,account,terminal:{algo_trading_enabled_in_terminal:false},bridge_mode:'read-only',fee_checks:{[symbol]:fee_check}};
      case 'mt5_get_account_snapshot':return account;
      case 'mt5_get_open_positions':return {count:0,positions:[],total_known_risk:0,unknown_risk_count:mode==='exposed'?1:0};
      case 'mt5_poll_state':polls++;return {symbols:{[symbol]:{ok:true,problems:[],h1_valid:true,h1_stale:mode==='stale',tick_fresh:true,tick_time_utc:at,
        last_closed_h1_open_utc:rows('H1').at(-1)[0],bid:10,ask:10.01,spread_points:1,fee_check}}};
      case 'mt5_get_market_context':return ctx;
      case 'mt5_get_market_snapshot': {
        const snap = snapshotFixture(symbol,now);
        Object.assign(snap,{source:'offline',specs:{eligible_for_trade_analysis:true}});
        snap.tick.spread_points=1;
        for (const [tf,frame] of Object.entries(snap.timeframes)) {
          const bars = rows(tf);
          if (mode==='bad-frame' && tf==='M15') bars.pop();
          frame.quality.last_closed_close_utc = frame.quality.last_closed_close_utc.replace('.000Z','Z');
          Object.assign(frame,{columns:['time_utc','open','high','low','close'],rows:bars});
        }
        return snap;
      }
      case 'mt5_get_closed_candles':return {symbol,timeframe:args.timeframe,as_of_utc:at,
        quality:{valid:true,stale:false,last_closed_close_utc:ctx.regime[args.timeframe].as_of_utc},
        candles:rows(args.timeframe).map(([time_utc,open,high,low,close])=>({time_utc,open,high,low,close}))};
      case 'mt5_calculate_position_size':
        sizes++;
        if (mode==='invalid-risk') return {approved:false,decision:'HOLD'};
        if ((mode==='reject' && sizes===2) || ['sizing-veto','ignored-veto'].includes(mode)) {
          return {...args,approved:false,decision:'HOLD',volume:null,as_of_utc:at,
            checks:[{passed:false}],reasons:['fixture sizing rejected']};
        }
        return sized(args,now);
      default:throw Error('unexpected tool: '+name);
    }
  }};
}
function mock(mode) {
  const hold = {symbol,decision:'HOLD'};
  const proposal = mode==='hold' ? hold : mode==='sell' ? ready(symbol,'SELL',10,11) :
    mode==='conditional' ? {...ready(symbol),status:'CONDITIONAL',trigger:null,conditions:['Wait for retest']} : ready(symbol);
  const final = mode==='sizing-veto' ? hold : proposal;
  const {traderReport,challenger} = reportsFor(proposal);
  const bill = total_micro_vnd=>({currency:'VND',total_micro_vnd,extra_micro_vnd:0});
  return async (url,options)=>{
    if (url === feeds.get('calendar')) return {status:200,text:()=>JSON.stringify([{country:'USD',date:new Date().toISOString(),impact:'High',title:'fixture'}])};
    if (url === feeds.get('cot')) return {status:200,text:()=>['099741','098662'].map(code=>['fixture','x',new Date(Date.now()-day).toISOString().slice(0,10),code,...Array(40).fill(10)].join(',')).join('\n')};
    if (url.endsWith('models')) return {status:200,json:()=>({billing:bill(0),data:[{id:model,max_model_len:20000,max_input_tokens:16000,max_output_tokens:1000}]})};
    const {tools,messages} = JSON.parse(options.body);
    const prompt = messages[0].content;
    const fn = tools?.[0].function;
    const content = prompt.includes('eight-agent Forex') ? `FINAL_DECISION: ${JSON.stringify(final)}` :
      prompt.includes('You are the Trader Agent') ? traderReport : prompt.includes('independent Risk Challenger') ?
        mode==='hold'?'HOLD':['veto','sizing-veto'].includes(mode)?challenger.report.replace('APPROVED','REJECTED'):challenger.report : 'offline evidence';
    const message = {role:'assistant',content};
    if (fn) {
      const args = Object.fromEntries(Object.entries(fn.parameters.properties).map(([k,v])=>[k,v.enum[0]]));
      if (mode==='wrong-id' && args.proposal_id) args.proposal_id='wrong';
      message.content = null;
      message.tool_calls=[{type:'function',id:'offline',function:{name:fn.name,arguments:JSON.stringify(args)}}];
    }
    return {status:200,json:()=>({model,billing:mode==='unbilled'?undefined:bill(30),usage:{prompt_tokens:20,completion_tokens:10,
      prompt_tokens_details:{cached_tokens:0,cache_write_tokens:0}},choices:[{message,finish_reason:fn?'tool_calls':'stop'}]})};
  };
}
for (const mode of ['ready','sell','hold','conditional','reject','sizing-veto','invalid-risk','ignored-veto',
  'bad-frame','stale','exposed','unbilled','wrong-id','veto']) test(`offline runner: ${mode}`,async t=>{
  const {session,options,events} = setup(t,mock(mode));
  const mt5 = bridge(mode);
  const budget = new AiBudgetGuard({maxRunsPerDay:1,maxTokensPerDay:200000});
  const cycle = runOnce({...options,server,session,mt5,budget});
  const outcomes = {
    ready:['BUY','BUY',2],sell:['SELL','SELL',2],hold:['WAIT','WAIT',0],
    conditional:['WAIT','CONDITIONAL',1],reject:['HOLD','BLOCKED',2],'sizing-veto':['HOLD','BLOCKED',1],
  };
  if (mode in outcomes) {
    const [decision,status,sizes] = outcomes[mode];
    const result = await cycle;
    assert.equal(result.decision,decision);
    assert.equal(result.status,status);
    assert.equal('entry' in result,decision==='BUY' || decision==='SELL');
    assert.deepEqual(mt5.counts(),[2,sizes]);
    assert.equal(budget.snapshot().runs,1);
    assert.equal(session.totals().requests,mode==='hold'?13:14);
    assert.equal(session.totals().pending,0);
    assert.deepEqual(events.filter(x=>x.status==='DONE' && names.includes(x.role)).map(x=>x.role),names);
    assert.equal(events.filter(x=>x.role==='main' && x.status==='DONE').length,1);
  } else {
    const error = {stale:'DATA-HOLD',exposed:'EXPOSURE',unbilled:'BILL_UNKNOWN','wrong-id':'ARGUMENTS',
      veto:'FINAL_CONTRACT','invalid-risk':'RISK_RESULT_INVALID','ignored-veto':'RISK_CONTRACT','bad-frame':'FRAME'}[mode];
    assert.ok(error);
    await assert.rejects(cycle,{message:error});
    if (['stale','exposed','bad-frame'].includes(mode)) assert.equal(session.totals().requests,0);
    if (mode==='unbilled') assert.equal(session.totals().pending,1);
    if (mode==='wrong-id') assert.equal(mt5.counts()[1],0);
  }
});
test('PAYG: explicit pay-as-you-go completes all roles with billed and usage totals',async t=>{
  const {session,options,events} = setup(t,mock('ready'),true);
  const mt5 = bridge('ready');
  const budget = new AiBudgetGuard({maxRunsPerDay:1,maxTokensPerDay:200000});
  const result = await runOnce({...options,server,session,mt5,budget});
  assert.equal(result.decision,'BUY');
  assert.equal(result.status,'BUY');
  assert.deepEqual(events.filter(x=>x.status==='DONE' && names.includes(x.role)).map(x=>x.role),names);
  assert.equal(events.filter(x=>x.role==='main' && x.status==='DONE').length,1);
  assert.equal(events.some(x=>x.status==='BILL_UNKNOWN'),false);
  assert.equal(session.totals().requests,14);
  assert.equal(session.totals().pending,0);
  assert.equal(session.totals().billedMicroVnd,330);
  assert.deepEqual(session.usage,{inputTokens:220,outputTokens:110});
});
test('PAYG: missing billing records pending costs instead of zero and the cycle continues',async t=>{
  const {session,options,events} = setup(t,mock('unbilled'),true);
  const mt5 = bridge('unbilled');
  const budget = new AiBudgetGuard({maxRunsPerDay:1,maxTokensPerDay:200000});
  const result = await runOnce({...options,server,session,mt5,budget});
  assert.equal(result.decision,'BUY');
  assert.equal(result.status,'BUY');
  assert.equal(session.totals().requests,14);
  assert.equal(session.totals().pending,11);
  assert.equal(session.totals().billedMicroVnd,0);
  assert.deepEqual(session.usage,{inputTokens:220,outputTokens:110});
  const unknown = events.filter(x=>x.status==='BILL_UNKNOWN');
  assert.equal(unknown.length,11);
  assert.ok(unknown.every(x=>x.detail?.requestUsage?.billedMicroVnd === null && x.detail.requestUsage.input === 20));
});

test('simulated execution lifecycle: Full Astra → auto entry → tighter SL → audit',async t=>{
  const {session,options} = setup(t,mock('ready'),true);
  const budget = new AiBudgetGuard({maxRunsPerDay:1,maxTokensPerDay:200000});
  const signal = await runOnce({...options,server,session,budget,mt5:bridge('ready')});
  const auditPath = join(options.directory,'simulated-audit.jsonl');
  const audit = new AuditLog(auditPath,message=>assert.fail(message));
  const controller = new AutoTradingController(join(options.directory,'simulated-auto.json'),e=>audit.append(e));
  const positions = [], fills = [], events = [];
  // In-memory test double: no credentials, broker, real market, or MT5 process.
  const mt5 = { async callTool(tool,args) {
    switch (tool) {
      case 'mt5_get_open_positions': return {count:positions.length,positions:structuredClone(positions)};
      case 'mt5_calculate_position_size': return sized(args,Date.now());
      case 'mt5_get_market_snapshot': return {analysis_allowed:true,symbol:args.symbol};
      case 'mt5_place_order': {
        assert.equal(positions.length,0);
        assert.equal(args.stop_loss,signal.stop);
        assert.equal(args.volume,signal.volume);
        positions.push({ticket:1,magic:DESK_MAGIC,symbol:args.symbol,direction:'BUY',volume:args.volume,
          current_price:11,stop_loss:args.stop_loss,risk_known:true});
        fills.push('open');
        return {placed:true,ticket:1};
      }
      case 'mt5_modify_position': {
        assert.equal(args.ticket,1);
        assert.ok(args.stop_loss > positions[0].stop_loss && args.stop_loss < positions[0].current_price);
        positions[0].stop_loss = args.stop_loss;
        fills.push('tighten');
        return {modified:true};
      }
      default: assert.fail(`Unexpected fixture tool: ${tool}`);
    }
  }};
  const gateway = new ExecutionGateway(mt5,()=>true,controller);
  const queue = new OrderQueue(mt5,()=>true,gateway,()=>controller.canAutoEntry());
  const intent = {at:signal.at,symbol,final:signal.decision,status:'READY_TO_EXECUTE',entry:signal.entry,
    stop_loss:signal.stop,take_profit:signal.targets,volume:signal.volume};
  assert.equal(controller.canAutoEntry(),false);
  assert.equal(controller.canAutoManage(),false);
  controller.setAutoEntry(true);
  await queue.offer(intent);
  assert.equal(queue.snapshot().outcomes[0].status,'placed');
  audit.append({kind:'auto-order',detail:{mode:'SIMULATED',status:'placed'}});
  await queue.offer(intent);
  assert.equal(queue.snapshot().outcomes[0].status,'failed');
  controller.setAutoPositionManagement(true);
  const manager = new PositionManager({mt5,gateway,controller,audit,emit:e=>events.push(e),budgetAvailable:()=>true,
    evaluate:async()=>({action:'MODIFY_SL',new_stop_loss:9.5,reasons:'Simulated trailing stop'})});
  await manager.sync();
  assert.deepEqual(fills,['open','tighten']);
  assert.equal(positions.length,1);
  assert.equal(positions[0].stop_loss,9.5);
  assert.ok(events.some(e=>e.type==='executed' && e.ok));
  const kinds = readFileSync(auditPath,'utf8').trim().split('\n').map(row=>JSON.parse(row).kind);
  assert.deepEqual(kinds,['auto-entry-on','auto-order','position-mgmt-on','position-proposal','position-action']);
});
