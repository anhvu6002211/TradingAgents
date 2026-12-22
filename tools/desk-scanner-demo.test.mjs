import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {shadowScanner, roster} from './desk-scanner.mjs';
import {topReview, demoEnv, demoPort} from './desk-scanner-demo.mjs';
import {verifiedDemo} from './desk-scanner-demo-profile.mjs';
import {tradingSymbols} from './deepseek-profile.mjs';
import {AiBudgetGuard} from '../dist/forex/ai-budget.js';
import {FOREX_AGENT_NAMES} from '../dist/forex/catalog.js';
import {contextFixture,snapshotFixture,ready,reportsFor,riskRun,sizeArgs,sized} from './forex-context-fixture.mjs';
import {dashboard} from './forex-web-fixture.mjs';

const start=Date.UTC(2026,0,6,12), iso=n=>new Date(n).toISOString();
const pick={symbol:'AUDUSDc',side:1,at:start};
const env={MT5_PYTHON:'mock',MT5_TERMINAL_PATH:'test',MT5_READONLY_ACCOUNT:'demo',MT5_LOGIN:'123',
  MT5_SERVER:'Broker-Demo',MT5_TRADING_ENABLED:'0',MT5_ALLOWED_SYMBOLS:roster,MT5_COSTS_CURRENCY:'USD'};
function temp(t){const dir=mkdtempSync(join(tmpdir(),'scanner-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return join(dir,'test.json');}
function fixture(options={}) {
  const f={now:start,armed:true,available:true,calls:[],sent:[],signals:[],...options};
  f.markets=tradingSymbols.map(symbol=>({symbol,running:false,failed:false,completed:8,total:8,dataIssue:null,feeIssue:null,
    analyzedH1Close:iso(start),result:{displayStatus:'HOLD',final:'HOLD',at:iso(start),duplicate:false}}));
  const controller={version:0,canAutoEntry:()=>f.armed,setEmergencyStop(){f.armed=false;f.stopped=true;}};
  f.top=topReview({controller, now:()=>f.now,markets:()=>f.markets,available:()=>f.available,currency:'USD',
    budget:new AiBudgetGuard({maxRunsPerDay:Infinity,maxTokensPerDay:Infinity}),
    mt5:{async callTool(name,args){
      if(name==='mt5_poll_state') return {symbols:{[pick.symbol]:{ok:true,h1_valid:true,h1_stale:false,tick_fresh:true,tick_time_utc:iso(f.now),
        last_closed_h1_open_utc:iso(start-3600000),problems:[],fee_check:{status:'OK',unit_confirmed:!f.badFee}}}};
      if(name==='mt5_get_market_context') return contextFixture(args.symbol,f.now);
      if(name==='mt5_get_market_snapshot') return snapshotFixture(args.symbol,f.now);
      if(name==='mt5_get_open_positions') return {positions:f.exposed?[{}]:[],count:f.exposed?1:0,unknown_risk_count:0,account_currency:'USD'};
      if(name==='mt5_calculate_position_size') return {...sized(args,f.now),account_type:f.real?'real':'demo',account_currency:'USD',equity:1000,balance:1200,
        existing_known_risk:0,positions_with_unknown_risk:0,config:{costs_currency:'USD',per_trade_risk_pct:0.01,max_total_risk_pct:0.01},
        sizing:{approved:true,volume:0.1,estimated_risk:10,combined_risk:10,existing_risk:0,allowed_risk:f.over?11:10}};
      throw Error(name);
    }},async analyze(prompt,signal,progress,tools){
      f.calls.push(prompt);const p={...ready(pick.symbol),order_type:f.limit?'LIMIT':'MARKET',take_profit:[12]};
      await tools.callTool('mt5_calculate_position_size',sizeArgs(p),signal,riskRun,p.proposal_id);
      f.change?.(f,controller);
      return {...reportsFor(p),agents:f.short?FOREX_AGENT_NAMES.slice(1):FOREX_AGENT_NAMES,status:'completed',
        answer:'FINAL_DECISION: '+JSON.stringify(p),usage:{inputTokens:1,outputTokens:1}};
    },emit:e=>f.signals.push(e.signal),async send(order,allowed){
      if(!allowed()) throw Error('expired');f.sent.push(order);if(f.timeout)throw Error('uncertain');return 'CONFIRMED';
    }});
  return f;
}

test('new V3 result only → one fresh 8/8 review → one matching MARKET, no scan replay',async t=>{
  const f=fixture(),file=temp(t), reads=[];
  const scan=()=>shadowScanner({file,allowed:()=>true,markets:()=>f.markets,now:()=>start,onTop:f.top.onTop,
    async read(req){reads.push(req);return {at:start,valid:20,quotes:{},funnel:{extras:16,setup:9,score:4,shortlist:2},
      rows:['AUDUSDc','AUDJPYc'].map((symbol,i)=>({symbol,side:1,entry:600,fee:2,score:89-i,rr:2}))};}});
  const scanner=scan();await scanner.poll();await f.top.idle();await scan().poll();
  f.top.onTop(pick);await f.top.idle();
  assert.equal(reads.length,1);assert.equal(f.calls.length,1);assert.match(f.calls[0],/AUDUSDc/);
  assert.equal(f.sent.length,1,f.top.status());assert.equal(f.sent[0].entry_price,10);assert.equal(f.sent[0].volume,0.1);
  assert.equal(f.sent[0].symbol,pick.symbol);assert.equal(f.signals[0].agentsConsulted.length,8);
  assert.deepEqual(scanner.view().funnel,{extras:16,setup:9,score:4,shortlist:2,shown:2});
  const d=dashboard();await d.send({liveSession:'fixture',scannerDemo:true,markets:f.markets,signals:[],positions:[],paused:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,shadow:scanner.view()});
  assert.match(d.el('shadow-status').textContent,/16\/24.*9.*4.*2.*2/);assert.match(d.el('worker').textContent,/DEMO/);
  assert.doesNotMatch(d.el('worker').textContent,/Tiền thật/);assert.deepEqual(d.posts,[]);
});
test('no AI without valid 5 HOLD, fresh extra, permission, and fee',async()=>{
  for(const opt of [{badFee:true},{available:false},{blocked:true},{primary:true},{old:true}]){
    const f=fixture(opt);if(opt.blocked) f.markets[0].result.displayStatus='WATCHLIST';
    f.top.onTop({...pick,...(opt.primary?{symbol:tradingSymbols[0]}:{}),...(opt.old?{at:start-31000}:{})});
    await f.top.idle();assert.equal(f.calls.length,0);assert.equal(f.sent.length,0);
  }
});
test('no send on Auto OFF, missing agent, exposure, over 1%, LIMIT, stale or revoked context, opposite side',async()=>{
  for(const opt of [{armed:false},{short:true},{exposed:true},{over:true},{limit:true},{opposite:true},
    {real:true},{change:f=>{f.markets[2].running=true;}},{change:f=>{f.available=false;}},{change:f=>{f.now+=3600000;}},
    {change:f=>{f.markets[0].startedAt=iso(start-1);}},
    {change:(f,c)=>{c.version+=2;}}]){
    const f=fixture(opt);f.top.onTop({...pick,side:opt.opposite?-1:1});await f.top.idle();
    assert.equal(f.calls.length,1);assert.equal(f.sent.length,0);
  }
});
test('uncertain send stops and does not retry',async()=>{
  const f=fixture({timeout:true});f.top.onTop(pick);await f.top.idle();f.top.onTop(pick);
  assert.equal(f.stopped,true);assert.equal(f.sent.length,1);
});
test('DEMO health rejects REAL and wrong pins; worker inherits no provider settings',()=>{
  const h={connected:true,bridge_mode:'read-only',account:{account_type:'demo',server:env.MT5_SERVER,currency:'USD'}};
  const p={account_currency:'USD',positions:[],count:0,unknown_risk_count:0};
  assert.ok(verifiedDemo(h,p,env));h.account.account_type='real';assert.ok(!verifiedDemo(h,p,env));
  for (const delta of [{MT5_READONLY_ACCOUNT:'real'},{MT5_SERVER:'Broker-Real'},{MT5_TRADING_ENABLED:'1'},{MT5_ALLOWED_SYMBOLS:'ALL'}])
    assert.throws(()=>demoEnv({...env,...delta}));
  const child=demoEnv({...env,TRADINGAGENTS_MODEL:'test'},pick.symbol);
  assert.equal(child.MT5_ALLOWED_SYMBOLS,pick.symbol);assert.equal(child.TRADINGAGENTS_MODEL,undefined);
});
test('DEMO worker protocol fails closed after lost acknowledgement', async t=>{
  const lock=temp(t);let launches=0;
  const port=demoPort(lock,env,(_,args,opts)=>{
    launches++;assert.ok(args.includes('--scanner-demo-market'));assert.equal(opts.env.MT5_READONLY_ACCOUNT,'demo');
    assert.equal(opts.env.DESK_DEMO_MARKET_WORKER,'1');assert.equal(opts.env.MT5_TRADING_ENABLED,'1');
    assert.equal(env.MT5_TRADING_ENABLED,'0');
    const c=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    c.stdin.on('data',data=>{if(String(data).startsWith('DEMO_COMMIT'))c.stdout.end();else c.stdout.write('DEMO_READY\n');});
    return c;
  });
  await assert.rejects(port({...pick,cycle:'fixture'},()=>true),/Unconfirmed/);
  assert.ok(existsSync(lock));assert.equal(await port(pick,()=>true),'REFUSED');assert.equal(launches,1);
});
