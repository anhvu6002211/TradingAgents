// Offline only: injected broker, no transport or model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLiveAutoDesk} from '../dist/forex/auto-entry.js';
import {AutoTradingController} from '../dist/forex/auto-controller.js';
import {AiBudgetGuard} from '../dist/forex/ai-budget.js';
import {FOREX_AGENT_NAMES} from '../dist/forex/catalog.js';
import {positionState,readExposure} from './desk-hold.mjs';
import {positionJournal,management} from './deepseek-management.mjs';
import {ready,reportsFor,riskRun,sizeArgs,sized,contextFixture,snapshotFixture} from './forex-context-fixture.mjs';
const symbols=['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'];
const now=Date.UTC(2026,0,5,12,10);
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'desk-mock-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir,ctrl:new AutoTradingController(join(dir,'stop.json'))};
}
const row=symbol=>({symbol,risk_known:true,stop_loss:9,risk_to_stop_account_currency:10});
test('symbol exposure rejects duplicate, invalid, unknown and stale rows',()=>{
  const state={positions:[row('GBPUSDc')],locked:false,checked:now};
  const read=symbol=>positionState({...state,symbol},now);
  assert.equal(readExposure(read,'GBPUSDc'),'OCCUPIED');
  assert.equal(readExposure(read,'BTCUSDc'),'FLAT');
  assert.equal(positionState(state,now),'OCCUPIED');
  assert.equal(positionState({...state,symbol:'BTCUSDc'},now+25001),'UNKNOWN');
  state.positions[0].risk_known=false;assert.equal(read('BTCUSDc'),'UNKNOWN');
  state.positions.push(row('GBPUSDc'));assert.equal(read('GBPUSDc'),'UNKNOWN');
});
for(const scenario of ['four','duplicate','over cap','unknown','per-order cap','revoked'])test('portfolio mock: '+scenario,async t=>{
  const {ctrl}=setup(t),orders=[],checks=[],diagnostics=[],snapshots=[];
  const open=scenario==='duplicate'?[row(symbols[0])]:[];
  const roster=scenario==='four'||scenario==='revoked'?symbols:[symbols[0]];
  let active=0,peak=0;
  const mt5={async callTool(name,args){const {symbol}=args;
    if(name==='mt5_poll_state')return {symbols:Object.fromEntries(roster.map(x=>[x,{
      ok:true,fee_check:{status:'OK',unit_confirmed:true},h1_valid:true,h1_stale:false,tick_fresh:true,
      tick_time_utc:new Date(now).toISOString(),problems:[],last_closed_h1_open_utc:'2026-01-05T11:00:00Z'}]))};
    if(name==='mt5_get_market_context')return contextFixture(symbol,now);
    if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol,now);
    if(name==='mt5_get_open_positions')return {positions:structuredClone(open),count:open.length,account_currency:'VNC',
      unknown_risk_count:scenario==='unknown'?1:0,total_known_risk:open.length*10};
    if(name!=='mt5_calculate_position_size')throw Error(name);
    const existing=scenario==='over cap'?31:open.length*10;
    const amount=scenario==='per-order cap'?10.01:10;
    return {...sized(args,now),balance:1200,equity:1000,account_currency:'VNC',existing_known_risk:existing,
      positions_with_unknown_risk:0,config:{costs_currency:'VNC',per_trade_risk_pct:.01,max_total_risk_pct:.04},
      sizing:{approved:true,volume:.1,estimated_risk:amount,allowed_risk:amount,existing_risk:existing,combined_risk:existing+amount}};
  }};
  const {runner}=createLiveAutoDesk({portfolio:true,now:()=>now,symbols:roster,mt5,analyzeOnStart:true,
    diagnostics:{append:d=>diagnostics.push(d)},snapshots:{append:d=>snapshots.push(d)},emit(){},
    budget:new AiBudgetGuard({maxRunsPerDay:20,maxTokensPerDay:10000}),
    async analyze(prompt,signal,progress,tools){
      const symbol=/desk run for (\w+)\./.exec(prompt)[1];
      const p={...ready(symbol),take_profit:[12],order_type:'MARKET'};
      await tools.callTool('mt5_calculate_position_size',sizeArgs(p),signal,riskRun,p.proposal_id);
      return {...reportsFor(p),exposure:'FLAT',exposureAfter:'FLAT',answer:'FINAL_DECISION: '+JSON.stringify(p),
        agents:FOREX_AGENT_NAMES,status:'completed',usage:{inputTokens:10,outputTokens:1}};
    }},ctrl,e=>checks.push(e),async(order,authorized)=>{
      assert.ok(authorized());active++;peak=Math.max(peak,active);
      await new Promise(resolve=>setImmediate(resolve));
      orders.push(order.symbol);open.push(row(order.symbol));active--;
      if(scenario==='revoked')ctrl.setAutoEntry(false);
      return 'CONFIRMED';
    });
  ctrl.setAutoEntry(true);await runner.pollOnce();await runner.idle();
  if(scenario==='four'){
    assert.deepEqual(orders.toSorted(),symbols.toSorted(),JSON.stringify(checks));assert.equal(peak,1);
    assert.equal(diagnostics.length,4);assert.equal(snapshots.length,4);
    for(const item of [...diagnostics,...snapshots])assert.equal(item.position_by_symbol[item.symbol].before,'FLAT');
  }else if(scenario==='revoked')assert.equal(orders.length,1);
  else {assert.equal(orders.length,0);assert.equal(checks[0].status,['unknown','duplicate'].includes(scenario)?'EXPOSURE':'RISK_REJECTED');}
});
test('independent plans, four AI reviews and closing one journal preserves peers',async t=>{
  const {dir,ctrl}=setup(t);const journal=positionJournal(join(dir,'plan.json'),symbols);
  const rows=symbols.map((symbol,i)=>{
    const fill={ticket:10+i,identifier:20+i,deal:30+i,price:10};
    journal.confirm({symbol,side:'buy',entry_price:10,stop_loss:9,take_profit:12,volume:.1},fill,{targets:[12],trigger:{kind:'IMMEDIATE'}});
    return {symbol,magic:26051,ticket:fill.ticket,identifier:fill.identifier,direction:'BUY',open_price:10,current_price:10.01,volume:.1,stop_loss:9,take_profit:12};
  });
  const seen=[];const manager=management({portfolioSymbols:symbols,controller:ctrl,journal,now:()=>now,blocked:()=>false,
    mt5:{async callTool(name,args){assert.equal(name,'mt5_get_market_context');return contextFixture(args.symbol,now);}},
    budget:{check:()=>({allowed:true}),record(){}},log(){},send(){assert.fail('HOLD must not send');},onUncertain(){},
    async analyze(task,signal,progress,tools,rules){seen.push(rules.symbol);return {agents:[],status:'failed',usage:{}};}});
  ctrl.setAutoPositionManagement(true);manager.poll(rows);await manager.idle();
  assert.deepEqual(seen.toSorted(),symbols.toSorted());
  const peers=symbols.slice(1).map(s=>journal.read(s));journal.confirm({...journal.read(symbols[0]),action:'CLOSE'},null);
  assert.equal(journal.read(symbols[0]),null);assert.deepEqual(symbols.slice(1).map(s=>journal.read(s)),peers);
});
