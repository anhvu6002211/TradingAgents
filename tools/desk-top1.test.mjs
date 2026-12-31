import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pairHold,primaryPair,secondary,shadowScanner} from './desk-scanner.mjs';
import {topOne} from './desk-top1.mjs';
import {pinWorker,roster} from './desk-scanner.mjs';
import {createLiveAutoDesk} from '../.forex-desk/eth-check-build/forex/auto-entry.js';
import {AiBudgetGuard} from '../.forex-desk/eth-check-build/forex/ai-budget.js';
import {FOREX_AGENT_NAMES} from '../.forex-desk/eth-check-build/forex/catalog.js';
import {contextFixture,snapshotFixture,ready,reportsFor,riskRun,sizeArgs,sized} from './forex-context-fixture.mjs';
const at=Date.UTC(2026,11,23,10), close=new Date(at).toISOString();
const primary=()=>primaryPair.map(symbol=>({symbol,failed:false,running:false,dataIssue:null,feeIssue:null,
  total:8,completed:8,analyzedH1Close:close,result:{at:close,displayStatus:'HOLD',final:'HOLD',duplicate:false}}));
const candidate={symbol:'AUDUSDc',entry:1.1,side:1,fee:0.0001,rr:2,score:90};
test('private worker receives only one exact approved symbol',()=>{
  const env={MT5_ALLOWED_SYMBOLS:roster};
  pinWorker(env,'AUDJPYc','1');
  assert.deepEqual(env,{MT5_ALLOWED_SYMBOLS:'AUDJPYc',DESK_TOP1_WORKER_SYMBOL:'AUDJPYc'});
  assert.throws(()=>pinWorker(env,'EURUSDc','1'));
  assert.throws(()=>pinWorker({MT5_ALLOWED_SYMBOLS:roster},'OTHER','1'));
});
for(const mode of ['BUY','SELL','LIMIT','no-limit','over','exposed','seven','off','revoked','portfolio','veto','lower-max','duplicate'])
  test(`Top 1 through Desk runner and simulated ports: ${mode}`,async()=>{
    const symbol='AUDJPYc',sell=mode==='SELL',limit=['LIMIT','no-limit'].includes(mode);
    const p={...ready(symbol,sell?'SELL':'BUY',10,sell?11:9),take_profit:[sell?8:12],order_type:limit?'LIMIT':'MARKET'};
    const portfolio=['portfolio','veto','lower-max','duplicate'].includes(mode);
    let armed=false, calls=0, sizes=0;
    const sent=[],controller={version:0,canAutoEntry:()=>armed,setEmergencyStop(){armed=false;}};
    const mt5={async callTool(name,args){
      if(name==='mt5_poll_state') return {symbols:{[symbol]:{ok:true,h1_valid:true,h1_stale:false,tick_fresh:true,tick_time_utc:close,
        problems:[],last_closed_h1_open_utc:new Date(at-3600000).toISOString(),fee_check:{status:'OK',unit_confirmed:true}}}};
      if(name==='mt5_get_market_context') return contextFixture(args.symbol,at);
      if(name==='mt5_get_market_snapshot') return snapshotFixture(args.symbol,at);
      if(name==='mt5_get_open_positions') {
        const positions=mode==='exposed'?[{}]:mode==='duplicate'?[{symbol,risk_known:true,stop_loss:9,risk_to_stop_account_currency:1}]:[];
        return {positions,count:positions.length,unknown_risk_count:0,total_known_risk:positions.length,account_currency:'VNC'};
      }
      if(name==='mt5_calculate_position_size') {
        const risk=mode==='over'?11:10;
        const volume=++sizes>=3 && mode==='lower-max' ? 0.09 : 0.1;
        return {...sized(args,at),volume,account_currency:'VNC',equity:1000,balance:1200,existing_known_risk:0,positions_with_unknown_risk:0,
          config:{costs_currency:'VNC',per_trade_risk_pct:0.01,max_total_risk_pct:portfolio?0.04:0.01},
          sizing:{approved:true,volume,estimated_risk:risk,combined_risk:risk,existing_risk:0,allowed_risk:10}};
      }
      throw Error('unexpected tool');
    }};
    const port=kind=>async(order,allowed)=>{
      if(mode==='revoked')controller.version++;
      if(!allowed() || !top.owns(order) || top.owns({...order}))return 'REFUSED';
      sent.push([kind,order.symbol,order.side]);return 'CONFIRMED';
    };
    const top=topOne({controller,markets:primary,available:()=>true,now:()=>at,submit:port('MARKET'),
      submitLimit:mode==='no-limit'||portfolio?undefined:port('LIMIT'),create:({symbols,submit,submitLimit})=>createLiveAutoDesk({
        symbols,mt5,portfolio,portfolioSymbols:portfolio?[...primaryPair,symbol]:undefined,now:()=>at,verifiedAnalysisClock:true,gate:{syncToH1:true},limitOrders:true,emit:()=>{},
        budget:new AiBudgetGuard({maxRunsPerDay:Infinity,maxTokensPerDay:Infinity}),
        async analyze(prompt,signal,progress,tools){
          calls++;
          await tools.callTool('mt5_calculate_position_size',sizeArgs(p),signal,riskRun,p.proposal_id);
          const reports=reportsFor(p);
          if(mode==='veto') reports.challenger.report=reports.challenger.report.replace('APPROVED','REJECTED');
          return {...reports,agents:mode==='seven'?FOREX_AGENT_NAMES.slice(1):FOREX_AGENT_NAMES,status:'completed',
            usage:{inputTokens:2,outputTokens:1},answer:`FINAL_DECISION: ${JSON.stringify(p)}`};
        }},controller,()=>{},submit,submitLimit)});
    armed=mode!=='off';top.onTop({symbol,side:sell?-1:1,at});await top.idle();
    assert.equal(calls,1,top.status());
    if(mode==='portfolio')assert.ok(sizes>=3,'precheck, sizing, recheck');
    assert.deepEqual(sent,['BUY','SELL','LIMIT','portfolio'].includes(mode)?[[p.order_type,symbol,p.decision.toLowerCase()]]:[],top.status());
  });
test('requires 4 current complete HOLDs, not stale, partial, conditional, blocked or active',()=>{
  assert.deepEqual(primaryPair,['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc']);
  assert.equal(new Set(secondary).size,25);
  assert.ok(primaryPair.every(s=>!secondary.includes(s)));
  assert.ok(['ETHUSDc','AUDJPYc'].every(s=>secondary.includes(s)));
  assert.equal(pairHold(primary().slice(2),at),false);
  for(const row of primary()){
    const rows=primary();
    rows.find(m=>m.symbol===row.symbol).result.displayStatus='DATA_HOLD';
    assert.equal(pairHold(rows,at),false,row.symbol);
  }
  assert.equal(pairHold(primary(),at),true);
  assert.equal(pairHold(primary().slice(1),at),false);
  for(const delta of [{running:true},{completed:7},{feeIssue:'unknown'},{failed:true},{dataIssue:'old'},
    {analyzedH1Close:null},{recovery:'queued'},...['WATCHLIST','DATA_HOLD','BLOCKED','BUY','SELL','CONDITIONAL'].map(displayStatus=>({result:{...primary()[0].result,displayStatus}}))]){
    const rows=primary();Object.assign(rows[0],delta);assert.equal(pairHold(rows,at),false);
  }
});
test('one fresh Top 1 per H1, no journal playback or stale permissions',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'top1-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const change of [false,true]){
    let version=0,reads=0; const picked=[];
    const make=()=>shadowScanner({focused:true,markets:primary,allowed:()=>true,file:join(dir,String(change)),
      revision:()=>version,now:()=>at,onTop:r=>picked.push(r),read:async req=>{
        reads++;if(change)version++;
        return {valid:29,at,quotes:{},rows:[candidate,{...candidate,symbol:'AUDJPYc',score:85}]};
      }});
    const scanner=make(); await scanner.poll();await scanner.poll();await make().poll();
    assert.equal(reads,1);assert.deepEqual(picked,change?[]:[{symbol:'AUDUSDc',side:1,at}]);
    if(!change)assert.equal(scanner.view().history[0].rows.length,1);
  }
});
test('mock winner only; stale HOLD, permission change, Auto OFF and opposite side cannot submit',async()=>{
  for(const mode of ['ok','off','change','opposite','stale']){
    let calls=0, sent=0;const rows=primary(),controller={version:0,canAutoEntry:()=>mode!=='off'};
    const top=topOne({markets:()=>rows,now:()=>at,controller,available:()=>true,
      submit:async(order,allowed)=>{if(allowed())sent++;return 'CONFIRMED';},
      create:({symbols:[symbol],submit})=>({runner:{pollOnce:async()=>{},analysisStatus:()=>[{completed:8,
        nextH1Close:new Date(at+3600000).toISOString(),analyzedH1Close:close}],recentSignals:()=>[],
        analyzeNow(){calls++;return {started:true};},async idle(){
          if(mode==='change')controller.version++;
          if(mode==='stale')rows[1].running=true;
          await submit({symbol,side:mode==='opposite'?'sell':'buy',expires_ms:at+20000},()=>true,{});
        }}})});
    top.onTop({...candidate,at});await top.idle();top.onTop({...candidate,at});await top.idle();
    assert.equal(calls,1);assert.equal(sent,mode==='ok'?1:0,mode);
  }
});

test('relaxed live profile keeps a single target pin and filters the exact thresholds',async t=>{
  const env={MT5_ALLOWED_SYMBOLS:roster,MT5_DESK_PORTFOLIO:'four-top1-v1'};
  pinWorker(env,'AUDUSDc','1');
  assert.equal(env.MT5_ALLOWED_SYMBOLS,roster);
  assert.equal(env.DESK_TOP1_WORKER_SYMBOL,'AUDUSDc');
  const dir=mkdtempSync(join(tmpdir(),'scanner-profile-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const [relaxed,score,rr,symbol,expected] of [[true,60,1.2,'AUDUSDc',1],[false,60,1.2,'AUDUSDc',0],
    [true,59,1.2,'AUDUSDc',0],[true,60,1.1999,'AUDUSDc',0],[true,80,2,'XAGUSDc',0],[true,80,2,'ETHUSDc',0]]){
    const picked=[];
    const scan=shadowScanner({file:join(dir,[relaxed,score,rr,symbol].join('-')),focused:true,relaxed,
      now:()=>at,markets:primary,allowed:()=>true,onTop:x=>picked.push(x),read:async request=>{
        assert.equal(!!request.relaxed,relaxed);
        return {valid:27,at,quotes:{},rows:[{...candidate,symbol,score,rr}]};
      }});
    await scan.poll();await scan.poll();assert.equal(picked.length,expected);
  }
});
