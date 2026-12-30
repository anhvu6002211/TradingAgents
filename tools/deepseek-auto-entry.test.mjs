// Offline only. Build: node_modules/.bin/tsc -p tsconfig.build.json --outDir .forex-desk/auto-entry-offline-build --noEmitOnError
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperAutoDesk } from '../.forex-desk/auto-entry-offline-build/forex/auto-entry.js';
import { createDeepSeekRehearsal } from './deepseek-paper-adapter.mjs';
import { fullDesk, livePort } from './deepseek-live.mjs';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { AutoTradingController } from '../.forex-desk/auto-entry-offline-build/forex/auto-controller.js';
import { AiBudgetGuard } from '../.forex-desk/auto-entry-offline-build/forex/ai-budget.js';
import { FOREX_AGENT_NAMES } from '../.forex-desk/auto-entry-offline-build/forex/catalog.js';
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from './forex-context-fixture.mjs';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'paper-auto-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const path = join(dir,'stop.json');
  const ctrl = new AutoTradingController(path);
  let now = options.clock ?? Date.UTC(2026,0,5,12,10), positions = 0;
  const symbols = options.symbols ?? ['BTCUSDc'];
  const audit = [], signals = [], unexpected = [], sizes = new Map();
  const mt5 = { async callTool(name,args){
    const {symbol} = args;
    if (options.bridge && Object.hasOwn(options.bridge, name)) return structuredClone(options.bridge[name]);
    switch(name){
      case 'mt5_poll_state': return {symbols:Object.fromEntries(symbols.map(s=>[s,{
        ok:true, fee_check:{status:'OK',unit_confirmed:true},h1_valid:true,h1_stale:false,
        tick_fresh:true,tick_time_utc:new Date(now).toISOString(),problems:[],last_closed_h1_open_utc:'2026-01-05T11:00:00Z'
      }]))};
      case 'mt5_get_market_context':return contextFixture(symbol,now);
      case 'mt5_get_market_snapshot':return snapshotFixture(symbol,now);
      case 'mt5_get_open_positions':{
        positions++;
        if (positions===2) {
          if(options.stop) desk.emergencyStop();
          if(options.toggle){desk.setPaperAuto(false);desk.setPaperAuto(true);}
          if(options.expire) now+=31000;
          if(options.fail) throw new Error('test bridge unavailable');
        }
        if(options.manual===positions) return {count:1,positions:[{magic:0}],account_currency:'VNC',unknown_risk_count:0};
        return {count:0,positions:[],account_currency:'VNC',unknown_risk_count:0};
      }
      case 'mt5_calculate_position_size':{
        const n=(sizes.get(symbol)??0)+1; sizes.set(symbol,n);
        const risk={...sized(args,now),account_currency:'VNC',equity:1000,balance:1200,existing_known_risk:0,positions_with_unknown_risk:0,
          config:{costs_currency:'VNC',per_trade_risk_pct:0.01,max_total_risk_pct:0.01},
          sizing:{approved:true,volume:0.1,estimated_risk:10,combined_risk:10,existing_risk:0,allowed_risk:10}};
        options.changeRisk?.(risk,n);return risk;
      }
      default:unexpected.push(name);throw new Error('Forbidden call in offline test');
    }
  }};
  const deps={symbols,mt5,now:()=>now,analyzeOnStart:true,
    emit(e){if(e.type==='signal')signals.push(e.signal);},
    budget:new AiBudgetGuard({maxRunsPerDay:10,maxTokensPerDay:10000}),
    async analyze(prompt,signal,progress,tools){
      const symbol=/desk run for (\w+)\./.exec(prompt)[1];
      const p=options.sell?{...ready(symbol,'SELL',10,11),take_profit:[8]}:{...ready(symbol),take_profit:[12]};
      Object.assign(p,options.patch);
      if(!options.missingProof)await tools.callTool('mt5_calculate_position_size',sizeArgs(p),signal,riskRun,p.proposal_id);
      if(options.armLate)desk.setPaperAuto(true);
      return {...reportsFor(p),answer:`FINAL_DECISION: ${JSON.stringify(p)}`,agents:options.agents??FOREX_AGENT_NAMES,
        status:'completed',usage:{inputTokens:10,outputTokens:1}};
    }};
  const record = e=>audit.push(e);
  if (options.submit) {
    const {runner}=fullDesk({...deps,client:options.client,controller:ctrl,audit:record,submit:options.submit});
    return {ctrl,audit,async run(arm=true){if(arm)ctrl.setAutoEntry(true);await runner.pollOnce();await runner.idle();assert.deepEqual(unexpected,[]);}};
  }
  const desk = options.client
    ? createDeepSeekRehearsal({...deps,client:options.client,controller:ctrl,audit:record})
    : createPaperAutoDesk(deps,ctrl,options.currency ?? 'VNC',record);
  async function run(arm=true){if(arm)desk.setPaperAuto(true);await desk.pollOnce();await desk.idle();assert.deepEqual(unexpected,[]);assert.equal(signals.length,symbols.length);return desk.position();}
  return {desk,run,ctrl,path,audit,sizes,signals};
}

for (const sell of [false,true]) test(`improved MARKET ${sell?'SELL':'BUY'}: retain original lot below the new maximum`,async t=>{
  const f=fixture(t,{sell,patch:{order_type:'MARKET',entry:sell?9.99:10.02},changeRisk(r,n){
    if(n===4) r.volume=r.sizing.volume=0.11;
  }});
  const pos=await f.run();
  assert.equal(f.sizes.get('BTCUSDc'),4);
  assert.equal(f.audit[0].status,'PAPER_OPEN');
  assert.equal(pos.volume,0.1);
  assert.equal(pos.price,sell?10:10.01);
});

for(const [name,step,entry,mutate,code] of [
  ['changed original maximum',3,10.02,r=>{r.volume=r.sizing.volume=0.11;},'original_volume_changed'],
  ['worse quote',4,10,r=>{r.volume=r.sizing.volume=0.11;},'quote_volume_changed'],
  ['reduced maximum',4,10.02,r=>{r.volume=r.sizing.volume=0.09;},'quote_volume_above_max'],
  ['inconsistent maximum',4,10.02,r=>{r.volume=0.11;},'quote_inconsistent_volume'],
  ['missing equity',4,10.02,r=>{delete r.equity;},'quote_invalid_budget_proof'],
  ['excess risk',4,10.02,r=>{r.volume=r.sizing.volume=0.11;r.sizing.estimated_risk=r.sizing.combined_risk=10.1;},'quote_risk_budget'],
  ['expired proof',4,10.02,r=>{r.tick.time_utc='2026-01-05T12:09:29Z';},'quote_stale_tick'],
  ['wrong entry echo',4,10.02,r=>{r.entry_price=10.02;},'quote_sizing_mismatch'],
]) test(`MARKET recheck blocks ${name} with a diagnostic`,async t=>{
  const f=fixture(t,{patch:{order_type:'MARKET',entry},changeRisk(r,n){if(n===step)mutate(r);}});
  assert.equal(await f.run(),undefined);
  assert.equal(f.sizes.get('BTCUSDc'),step);
  assert.equal(f.audit[0].status,'RISK_REJECTED');
  assert.ok(f.signals[0].entryCheck.reasons.some(r=>r.endsWith(`(${code})`)));
});

test('real Python risk engine with FakeMt5: paper size respects the 1% cap',async t=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  const python=join(root,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
  const bridge=JSON.parse(execFileSync(python,['-I','-'],{cwd:root,encoding:'utf8',input:`
import sys, os, json
from unittest.mock import patch
sys.path.insert(0,'mt5-bridge')
from test_service import build, seed_rates, ENV
from fake_mt5 import FakeMt5, NOW_UTC
with patch.dict(os.environ, ENV, clear=True):
    fake = FakeMt5(NOW_UTC)
    seed_rates(fake, 'EURUSD')
    svc = build(fake)
    result = dict(mt5_get_open_positions=svc.open_positions(),
                  mt5_get_market_snapshot=svc.market_snapshot('EURUSD'),
                  mt5_calculate_position_size=svc.position_size('EURUSD','buy',1.10012,1.09812))
    assert not fake.forbidden_calls
    print(json.dumps(result,allow_nan=False))
`}));
  const risk=bridge.mt5_calculate_position_size;
  const f=fixture(t,{bridge,clock:Date.parse(risk.as_of_utc),symbols:['EURUSD'],currency:'USD',
    patch:{entry:1.10012,stop_loss:1.09812,take_profit:[1.11]}});
  const order=await f.run();
  assert.equal(f.audit[0].status,'PAPER_OPEN');
  assert.equal(order.volume,risk.volume);
  assert.ok(risk.sizing.estimated_risk<=0.01*Math.min(risk.balance,risk.equity));
});

// Run the actual isolated Desk scheduler and evidence store, but with a scripted client.
// The two versions have different entry contracts. Only the strict tools bind a sizing
// proof to the real challenger run ID; never manufacture one from the model's text.
function scriptedClient(variant) {
  const symbol='BTCUSDc';
  const p={...ready(symbol),take_profit:[12]};
  const usage={inputTokens:1,outputTokens:1};
  const client={model:'offline',async *stream({system,messages}) {
    const challenger=system.includes('You are the independent Risk Challenger');
    const trader=system.includes('You are the Trader Agent');
    if(challenger && !messages.some(m=>m.role==='tool')) {
      yield {type:'tool-call',callId:'sizing',name:'mt5_calculate_position_size',args:{...sizeArgs(p),proposal_id:variant==='unbound'?'different':p.proposal_id}};
      yield {type:'finish',reason:'tool-calls',usage};return;
    }
    const final=variant==='legacy'?{symbol,decision:'BUY',entry:10,stop_loss:9,take_profit:[12]}:p;
    const text=system.startsWith('Synthesize')?`FINAL_DECISION: ${JSON.stringify(final)}`:
      trader?reportsFor(p).traderReport:challenger?reportsFor(p).challenger.report:'Synthetic analyst report';
    yield {type:'text',text};yield {type:'finish',reason:'stop',usage};
  }};
  return client;
}
for (const variant of ['ready','off','unbound','uncertain']) test(`LIVE offline ${variant}`,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'live-fake-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const lock=join(dir,'lock');
  const sent=[];
  const submit=livePort(lock,()=>{},()=>{
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    let order;
    child.stdin.on('data',data=>{
      if(!order){ order=JSON.parse(String(data));child.stdout.write('READY\n');return; }
      assert.equal(String(data),`COMMIT ${order.cycle}\n`);
      assert.equal(existsSync(lock),true);sent.push(order);
      child.stdout.end(variant==='uncertain'?'UNCERTAIN\n':'CONFIRMED 123\n');
    });
    return child;
  });
  const f=fixture(t,{clock:Date.now(),client:scriptedClient(variant),submit});
  await f.run(variant!=='off');
  const allowed=['ready','uncertain'].includes(variant);
  assert.equal(f.audit[0]?.status,({ready:'LIVE_CONFIRMED',off:'DISABLED',unbound:'NOT_READY',uncertain:'LIVE_UNCERTAIN'})[variant]);
  assert.equal(sent.length,Number(allowed));
  if(allowed)assert.deepEqual([sent[0].stop_loss,sent[0].take_profit,sent[0].volume],[9,12,0.1]);
  assert.equal(f.ctrl.snapshot().emergencyStop,variant==='uncertain');
  assert.equal(existsSync(lock),variant==='uncertain');
});
for(const variant of ['ready','legacy','unbound'])test(`8-role DeepSeek scheduler to paper entry: ${variant}`,async t=>{
  const f=fixture(t,{clock:Date.now(),client:scriptedClient(variant)});
  const order=await f.run();
  assert.equal(f.audit[0].status,variant==='ready'?'PAPER_OPEN':'NOT_READY');
  assert.equal(order?.mode,variant==='ready'?'PAPER':undefined);
  assert.ok(f.sizes.get('BTCUSDc')>=1);
});

test('OFF at startup; enabling during an analysis never replays it',async t=>{
  for(const opts of [{},{armLate:true}]){const f=fixture(t,opts);assert.equal(await f.run(false),undefined);assert.notEqual(f.audit[0].status,'PAPER_OPEN');}
});
for(const sell of [false,true])test(`one simulated ${sell?'SELL':'BUY'} at the correct quote with sizing, SL and TP`,async t=>{
  const f=fixture(t,{sell});const pos=await f.run();assert.equal(f.audit[0].status,'PAPER_OPEN');assert.equal(pos.mode,'PAPER');
  assert.equal(pos.side,sell?'sell':'buy');assert.equal(pos.price,sell?10:10.01);assert.equal(pos.volume,0.1);
  assert.equal(pos.stopLoss,sell?11:9);assert.equal(pos.takeProfit,sell?8:12);assert.equal(f.sizes.get(pos.symbol),sell?3:4);
  assert.equal(new AutoTradingController(f.path).canAutoEntry(),false);
});
for(const sell of [false,true])test(`paper ${sell?'SELL':'BUY'} MARKET without TP keeps SL and returns null takeProfit`,async t=>{
  const f=fixture(t,{sell,patch:{order_type:'MARKET',take_profit:[]}});const pos=await f.run();
  assert.equal(f.audit[0].status,'PAPER_OPEN');assert.equal(pos.mode,'PAPER');
  assert.equal(pos.side,sell?'sell':'buy');assert.equal(pos.price,sell?10:10.01);assert.equal(pos.volume,0.1);
  assert.equal(pos.stopLoss,sell?11:9);assert.equal(pos.takeProfit,null);
});
test('competing symbols share one reservation',async t=>{
  const f=fixture(t,{symbols:['BTCUSDc','GBPUSDc']});assert.ok(await f.run());assert.equal(f.audit.filter(r=>r.status==='PAPER_OPEN').length,1);
});
test('emergency stop during the final check stays latched after restart',async t=>{
  const f=fixture(t,{stop:true});assert.equal(await f.run(),undefined);assert.equal(new AutoTradingController(f.path).canExecute(),false);
});
for(const [name,opts] of Object.entries({
  'missing specialist':{agents:FOREX_AGENT_NAMES.slice(0,7)}, 'missing challenger proof':{missingProof:true},
  'omitted TP':{patch:{take_profit:undefined}}, 'malformed TP':{patch:{take_profit:[0]}}, 'wrong TP':{patch:{take_profit:[9]}}, 'missing SL':{patch:{stop_loss:null}},
  'wrong SL':{patch:{stop_loss:11}}, 'conditional setup':{patch:{status:'CONDITIONAL'}},
  'manual exposure':{manual:1}, 'position appeared after sizing':{manual:2}, 'unavailable bridge':{fail:true},
  'changed permissions':{toggle:true}, 'stale quote':{expire:true},
  'risk exceeds equity cap':{changeRisk:r=>{r.sizing.estimated_risk=r.sizing.combined_risk=10.1;}},
  'risk exceeds smaller balance':{changeRisk:r=>{r.balance=900;}},
  'invalid total cap':{changeRisk:r=>{r.config.max_total_risk_pct=0.02;}},
  'invalid per trade cap':{changeRisk:r=>{r.config.per_trade_risk_pct=0.02;}},
  'wrong cost units':{changeRisk:r=>{r.config.costs_currency='USD';}},
  'reduced final sizing':{changeRisk:(r,n)=>{if(n===4)r.volume=r.sizing.volume=0.05;}},
  'final risk denied':{changeRisk:(r,n)=>{if(n===3)r.approved=false;}},
}))test(`blocks ${name}`,async t=>{const f=fixture(t,opts);assert.equal(await f.run(),undefined);assert.notEqual(f.audit[0].status,'PAPER_OPEN');});
