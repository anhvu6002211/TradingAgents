// Offline only: clock, candles, analyst reports and all ports are synthetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import {ForexDeskRunner} from '../dist/forex/desk-runner.js';
import {AiBudgetGuard} from '../dist/forex/ai-budget.js';
import {contextFixture,ready,reportsFor,sizeArgs,sized,riskRun,snapshotFixture} from './forex-context-fixture.mjs';
import {dashboard} from './forex-web-fixture.mjs';
import {fullDesk} from './deepseek-live.mjs';
import {createForexCatalog,entryAnalysisV34} from '../dist/forex/catalog.js';

const symbol='BTCUSDc', base=Date.UTC(2026,11,21,17), iso=t=>new Date(t).toISOString();
const quarter=900000, closeSlot=now=>Math.floor(now/quarter)*quarter;
const p={symbol,side:'BUY',low:9.5,high:10,invalidation:9,retest:true,bars:4};
const hold=`FINAL_DECISION: ${JSON.stringify({symbol,decision:'HOLD'})}`;
const line=plan=>`M15_WATCH: ${JSON.stringify(plan)}\n${hold}`;
const team=Array.from({length:8},(_,i)=>`role${i}`);
function series(now,bar={}) {
  const close=closeSlot(now);
  return {symbol,timeframe:'M15',as_of_utc:iso(now),quality:{valid:true,stale:false,last_closed_close_utc:iso(close)},
    candles:[{time_utc:iso(close-quarter),closed:true,open:9.8,high:11,low:9.6,close:10.2,...bar}]};
}
function fixture({max=10,global=10,answers=[line(p),hold],exposure='FLAT',sample=series,watchOnly=false,proof=false}={}) {
  let now=base+2000, version=0;
  const prompts=[],calls=[],events=[];
  const proposal={...ready(symbol),order_type:'MARKET',take_profit:[12]};
  const runner=new ForexDeskRunner({symbols:[symbol],requiredAgents:team,now:()=>now,permissionVersion:()=>version,
    analyzeOnStart:true,trackOpportunities:()=>true,watchOnly:watchOnly?[symbol]:[],limitOrders:true,
    gate:{syncToH1:true,maxCallsPerUtcDay:max},budget:new AiBudgetGuard({maxRunsPerDay:global,maxTokensPerDay:1000},undefined,()=>new Date(now)),
    emit:e=>events.push(e),mt5:{async callTool(name,args){
      calls.push(name);
      if(name==='mt5_poll_state')return {symbols:{[symbol]:{ok:true,h1_valid:true,h1_stale:false,tick_fresh:true,
        tick_time_utc:iso(now),fee_check:{status:'OK',unit_confirmed:true},problems:[],bid:10,ask:10.01,
        last_closed_h1_open_utc:iso(Math.floor(now/3600000)*3600000-3600000)}}};
      if(name==='mt5_get_market_context')return contextFixture(symbol,now);
      if(name==='mt5_get_closed_candles'){assert.deepEqual(args,{symbol,timeframe:'M15',count:10});return sample(now);}
      if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol,now);
      if(name==='mt5_calculate_position_size')return sized(args,now);
      throw Error('Unexpected call');
    }},async analyze(prompt,signal,progress,tools){
      const answer=answers[prompts.length]??hold;prompts.push(prompt);
      const directional=answer==='direction';
      if(directional && proof) await tools.callTool('mt5_calculate_position_size',sizeArgs(proposal),signal,riskRun,proposal.proposal_id);
      return {answer:directional?`FINAL_DECISION: ${JSON.stringify(proposal)}`:answer,agents:team,exposure,exposureAfter:exposure,
        status:'completed',usage:{inputTokens:1,outputTokens:1},...(directional?reportsFor(proposal):{})};
    }});
  return {runner,prompts,calls,events,status:()=>runner.analysisStatus()[0],revoke:()=>version++,
    advance(ms){now+=ms;},
    async poll(n,ms=2000){now=base+n*quarter+ms;await runner.pollOnce();await runner.idle();}};
}

test('LIMIT enabled: report both entry alternatives; missing or duplicate codes never upgrade HOLD',async()=>{
  for(const [labels,market,limit] of [
    ['MARKET_REASON: WAIT_CONFIRMATION\nLIMIT_REASON: LOW_NET_RR','WAIT_CONFIRMATION','LOW_NET_RR'],
    ['MARKET_REASON: WAIT_SETUP\nMARKET_REASON: DATA_GAP\nLIMIT_REASON: PRIVATE_FIXTURE',null,null],
    ['LIMIT_REASON: HIGH_COST',null,'HIGH_COST'],
  ]) {
    const f=fixture({answers:[labels+'\n'+hold]});await f.poll(0);
    assert.match(f.prompts[0],/MARKET_REASON:.*LIMIT_REASON:/);
    assert.ok(f.prompts[0].includes('never as a veto, and never use LOW_NET_RR as a blocker')); assert.ok(!f.prompts[0].includes('at or above 1.3'));
    const s=f.status();assert.equal(s.result.final,'HOLD');assert.equal(s.holdStage,'AI_HOLD');
    assert.equal(s.holdEvidence.marketReason,market);assert.equal(s.holdEvidence.limitReason,limit);
    assert.equal(s.opportunity,undefined);assert.ok(!f.calls.includes('mt5_calculate_position_size'));
    const d=dashboard();await d.send({liveSession:'mock',markets:[s],positions:[],signals:[],paused:false,
      tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false});
    const text=d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
    assert.match(text,market?/MARKET: Chờ xác nhận · LIMIT: R\/R thấp/:/So sánh chưa đủ · vẫn giữ HOLD/);
    assert.doesNotMatch(text,/PRIVATE_FIXTURE/);
  }
});

test('REASON lines: first valid code wins, bounded explanation is ignored, invalid and duplicate lines stay null',async()=>{
  for(const [labels,market,limit] of [
    ['MARKET_REASON: WAIT_CONFIRMATION — chờ nến M15 đóng trên kháng cự\nLIMIT_REASON: NO_LEVEL — chưa có vùng LIMIT độc lập','WAIT_CONFIRMATION','NO_LEVEL'],
    ['MARKET_REASON: BREAK_ABOVE — close above resistance first\nLIMIT_REASON: LOW_NET_RR: net reward/risk after costs is 1.1','BREAK_ABOVE','LOW_NET_RR'],
    ['MARKET_REASON: NO_STRUCTURE — no actionable pattern\nMARKET_REASON: DATA_GAP — duplicate line must not upgrade\nLIMIT_REASON: PRIVATE_FIXTURE — not a code',null,null],
    ['MARKET_REASON: PRIVATE_FIXTURE — explanation first\nLIMIT_REASON: explanation before WAIT_SETUP',null,null],
  ]) {
    const f=fixture({answers:[labels+'\n'+hold]});await f.poll(0);
    const s=f.status();assert.equal(s.result.final,'HOLD');assert.equal(s.holdStage,'AI_HOLD');
    assert.equal(s.holdEvidence.marketReason,market);assert.equal(s.holdEvidence.limitReason,limit);
    assert.equal(s.opportunity,undefined);assert.ok(!f.calls.includes('mt5_calculate_position_size'));
  }
});

test('V3.4: only the flat entry Trader gets the discretionary analysis policy, never the challenger',()=>{
  for(const exposure of [undefined,'FLAT','OCCUPIED','UNKNOWN']){
    const {agents}=createForexCatalog({agents:[],skills:[],notices:[]},exposure);
    assert.deepEqual(agents.filter(a=>a.prompt.includes(entryAnalysisV34)).map(a=>a.name),
      exposure==='FLAT'?['fx-trader-agent']:[]);
  }
  assert.match(entryAnalysisV34,/not unanimity/);
  assert.match(entryAnalysisV34,/corrective H1 move against H4/);
  assert.match(entryAnalysisV34,/M15 confirmation is a plus, not a prerequisite/);
  assert.match(entryAnalysisV34,/Never promote a prior watch into a ready order without fresh evidence in this round/);
  assert.match(entryAnalysisV34,/Prefer the route that is executable now/);
  assert.match(entryAnalysisV34,/explain the distinct safety blockers; otherwise the conditional-force rule applies/);
  assert.ok(entryAnalysisV34.includes('Treat H4 as context, not as a gate'));
  assert.ok(entryAnalysisV34.includes('H1 direction plus M15 timing in the same direction'));
  assert.ok(entryAnalysisV34.includes('Net reward/risk after costs is reported for measurement only and is never a veto')); assert.ok(!entryAnalysisV34.includes('1.3'));
  assert.match(entryAnalysisV34,/Price touch must be the only remaining event/);
  const flatAgents=createForexCatalog({agents:[],skills:[],notices:[]},'FLAT').agents;
  const trader=flatAgents.find(a=>a.name==='fx-trader-agent');
  assert.ok(trader.prompt.includes('A BUY/SELL needs an H1 setup with M15 timing in the same direction'));
  assert.ok(trader.prompt.includes('Do not choose HOLD only because confirmation would be nicer or because reward/risk is low')); assert.ok(!trader.prompt.includes('reach 1.3')); assert.ok(!trader.prompt.includes('at or above 1.3'));
});

test('V3.4: specific reasons render separately without creating a watch, sizing or sending',async()=>{
  for(const [market,limit,mText,lText] of [
    ['BREAK_ABOVE','NO_LEVEL','Chờ nến đóng trên kháng cự','Chưa có vùng đặt LIMIT độc lập'],
    ['BREAK_BELOW','OUTSIDE_BOUNDS','Chờ nến đóng dưới hỗ trợ','Giá vào ngoài khoảng cho phép'],
    ['RETEST_REQUIRED','NO_STOP','Cần kiểm tra lại vùng giá','Chưa xác định được SL theo cấu trúc'],
    ['NO_STRUCTURE','NO_LEVEL','Chưa có cấu trúc giá rõ ràng','Chưa có vùng đặt LIMIT độc lập'],
  ]){
    const f=fixture({answers:[`HOLD_REASON: ${market}\nMARKET_REASON: ${market}\nLIMIT_REASON: ${limit}\n${hold}`]});
    await f.poll(0);
    const s=f.status();assert.equal(s.result.final,'HOLD');assert.equal(s.opportunity,undefined);
    assert.equal(s.holdEvidence.reason,market);assert.equal(s.holdEvidence.finalCheck,'NOT_CHECKED');
    assert.ok(!f.calls.includes('mt5_calculate_position_size'));
    const d=dashboard();await d.send({liveSession:'mock',markets:[s],positions:[],signals:[],paused:false,
      tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false});
    const text=d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
    assert.ok(text.includes('V3.5 · Chẩn đoán HOLD'));
    assert.ok(text.includes(`MARKET: ${mText} · LIMIT: ${lText}`));
  }
});

test('V3.4: independent immediate MARKET needs no watch but still needs exact sizing proof and flat exposure',async()=>{
  for(const [exposure,proof,expected] of [['FLAT',true,'BUY'],['FLAT',false,'HOLD'],['UNKNOWN',true,'HOLD'],['OCCUPIED',true,'HOLD']]){
    const f=fixture({answers:['direction'],proof,exposure});await f.poll(0);
    assert.equal(f.status().result.final,expected);
    assert.equal(f.status().opportunity,undefined);
    assert.ok(!f.calls.includes('mt5_get_closed_candles'));
    assert.equal(f.calls.filter(n=>n==='mt5_calculate_position_size').length,expected==='BUY'?2:Number(proof));
  }
});

function breakoutBars(now,close=11.5){
  const raw=series(now,{close,high:12,low:8});
  const slot=closeSlot(now);
  raw.candles.unshift(...Array.from({length:4},(_,i)=>({time_utc:iso(slot-(5-i)*quarter),closed:true,
    open:10,high:11,low:9,close:10})));
  return raw;
}

test('V3.5: fresh M15 break after flat HOLD triggers just one extra review, never an order by itself',async()=>{
  for(const close of [11.5,8.5]){
    const f=fixture({answers:[hold,hold,hold],sample:t=>breakoutBars(t,close)});
    for(const n of [0,1,1,2,3])await f.poll(n);
    assert.equal(f.prompts.length,2);assert.match(f.prompts[1],/fresh M15 range break/);
    assert.equal(f.status().result.final,'HOLD');assert.equal(f.status().opportunity,undefined);
    assert.ok(!f.calls.includes('mt5_calculate_position_size'));
    await f.poll(4);assert.equal(f.prompts.length,3);assert.match(f.prompts[2],/new closed H1/);
  }
});

test('V3.5: after a terminal watch and fresh hourly HOLD discovery resumes without reusing that plan',async()=>{
  const f=fixture({answers:[line(p),hold,hold],sample:breakoutBars});
  await f.poll(0);await f.poll(1);assert.equal(f.status().opportunity.phase,'INVALIDATED');
  await f.poll(4);await f.poll(5);assert.equal(f.prompts.length,3);
  assert.match(f.prompts[2],/fresh M15 range break/);assert.doesNotMatch(f.prompts[2],/Previous observation/);
});

test('V3.5: strict close only, no late, wrong, invalid or replayed samples',async()=>{
  for(const change of [b=>b.candles.at(-1).close=11,b=>b.candles.at(-1).close=9,b=>b.candles.at(-1).closed=false,
    b=>b.candles.shift(),b=>b.quality.stale=true,b=>b.quality.valid=false,b=>b.symbol='ETHUSDc',
    b=>b.candles[0].time_utc=b.candles[1].time_utc,b=>b.as_of_utc=iso(base+quarter+3000),
    b=>b.quality.last_closed_close_utc=iso(base),b=>b.candles[1].low=12,()=>{throw Error('offline read failed');}]){
    const f=fixture({answers:[hold],sample:t=>{const b=breakoutBars(t);change(b);return b;}});
    await f.poll(0);await f.poll(1);await f.poll(1,35000);
    assert.equal(f.prompts.length,1);assert.equal(f.calls.filter(n=>n==='mt5_get_closed_candles').length,1);
  }
  const f=fixture({answers:[hold],sample:breakoutBars});await f.poll(0);await f.poll(1,90000);
  assert.equal(f.prompts.length,1);assert.ok(!f.calls.includes('mt5_get_closed_candles'));
});

test('V3.5: no bypass of watch retest, exposure, budget, pause, revocation or sizing',async()=>{
  for(const opt of [{answers:[line(p)]},{global:1},{max:1},{watchOnly:true},{exposure:'UNKNOWN'},
    {exposure:'OCCUPIED'},{paused:true},{revoked:true},{answers:['M15_WATCH: broken\n'+hold]}]){
    const f=fixture({answers:[hold],...opt,sample:t=>{
      if(opt.revoked)f.revoke();
      if(opt.paused){f.runner.paused=true;f.runner.paused=false;}
      const b=breakoutBars(t);b.candles.at(-1).low=9.6;return b;
    }});
    await f.poll(0);await f.poll(1);assert.equal(f.prompts.length,1);
    if(opt.answers?.[0]===line(p))assert.equal(f.status().opportunity.phase,'WAIT_RETEST');
  }
  for(const proof of [false,true]){
    const f=fixture({answers:[hold,'direction'],sample:breakoutBars,proof});await f.poll(0);await f.poll(1);
    assert.equal(f.prompts.length,2);assert.equal(f.status().result.final,proof?'BUY':'HOLD');
  }
});

test('M15: a small lead requires real catch-up, never a clock adjustment or second read',async()=>{
  for (const action of ['advance','frozen','revoke','rollover','excess']) {
    const lead=action==='excess'?17:4;
    const f=fixture({sample:now=>{
      if(action!=='frozen' && action!=='excess') setTimeout(()=>action==='revoke'?f.revoke():f.advance(lead),0);
      return {...series(now),as_of_utc:iso(now+lead)};
    }});
    await f.poll(0);await f.poll(1,action==='rollover'?quarter-3:2000);
    const s=f.status();
    if(action==='revoke') assert.equal(s.opportunity,undefined);
    else {
      assert.equal(s.m15Checks[0]?.reason,'FUTURE',action);assert.equal(s.m15Checks[0].leadMs,lead);
      assert.equal(s.m15Checks[0].recovered,action==='advance');
      assert.equal(s.opportunity.lastClose,action==='advance'?base+quarter:base);
      assert.equal(s.opportunity.issue,action==='advance'?undefined:'NO_DATA');
    }
    assert.equal(f.prompts.length,1);assert.equal(f.calls.filter(c=>c==='mt5_get_closed_candles').length,1);
  }
});

test('M15: pending read failure, then same-slot recovery, UI and history stay distinct',async()=>{
  let calls=0;
  const f=fixture({sample:now=>{if(!calls++)throw Error('PRIVATE_FIXTURE');return series(now);}});
  await f.poll(0);await f.poll(1);await f.poll(1,25000);
  assert.equal(calls,1);assert.equal(f.status().m15Checks[0].reason,'READ_ERROR');
  assert.equal(f.status().opportunity.issue,'NO_DATA');
  f.status().m15Checks[0].reason='tamper';
  await f.poll(1,34000);const s=f.status();
  assert.equal(s.m15Checks[0].recovered,true);assert.equal(s.opportunity.issue,undefined);
  assert.equal(s.opportunity.phase,'WAIT_RETEST');assert.equal(f.prompts.length,1);
  const d=dashboard();await d.send({liveSession:'mock',markets:[s],positions:[],signals:[],paused:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false});
  const text=d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
  assert.match(text,/Không đọc được nến.*đã nhận lại nến/);assert.doesNotMatch(text,/PRIVATE_FIXTURE|NO_DATA/);
});

test('HOLD → breakout → later retest → one fresh review, no order; H1 still runs',async()=>{
  const f=fixture();await f.poll(0);assert.match(f.prompts[0],/M15_WATCH/);
  assert.equal(f.status().opportunity.phase,'WAIT_CLOSE');
  f.status().opportunity.plan.high=999;assert.equal(f.status().opportunity.plan.high,10);
  await f.poll(1);await f.poll(1);assert.equal(f.prompts.length,1);
  assert.equal(f.status().opportunity.phase,'WAIT_RETEST');
  const d=dashboard();await d.send({liveSession:'mock',markets:[f.status()],positions:[],signals:[],paused:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false});
  const text=d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
  assert.match(text,/Chờ kiểm tra lại vùng.*không phải lệnh.*9.5–10/);
  await f.poll(2);await f.poll(2);await f.poll(3);
  assert.equal(f.prompts.length,2);assert.match(f.prompts[1],/fresh review after M15 confirmation/);
  assert.match(f.prompts[1],/Previous observation.*REVIEWED/);
  assert.equal(f.calls.filter(n=>n==='mt5_get_closed_candles').length,2);
  assert.ok(!f.calls.includes('mt5_calculate_position_size'));
  assert.equal(f.status().result.final,'HOLD');assert.equal(f.status().result.duplicate,true);
  await f.poll(4);assert.equal(f.prompts.length,3);assert.match(f.prompts[2],/new closed H1/);
});

test('a confirmed watch never replaces exact fresh sizing and a new eight-agent decision',async()=>{
  for(const proof of [false,true]){
    const f=fixture({answers:[line({...p,retest:false}),'direction'],proof});await f.poll(0);await f.poll(1);
    assert.equal(f.status().result.final,proof?'BUY':'HOLD');
    assert.equal(f.calls.filter(n=>n==='mt5_calculate_position_size').length,proof?2:0);
    assert.equal(f.status().opportunity,undefined);
  }
});

test('budget, per-symbol daily cap, watch-only, exposure, paused runner and revoked rights cannot schedule a review',async()=>{
  for(const opts of [{max:1},{global:1},{watchOnly:true},{exposure:'OCCUPIED'},{exposure:'UNKNOWN'},{paused:true},{revoked:true}]){
    const f=fixture(opts);await f.poll(0);
    if(opts.paused){f.runner.paused=true;f.runner.paused=false;}
    if(opts.revoked)f.revoke();
    await f.poll(1);await f.poll(2);assert.equal(f.prompts.length,1);
    if(opts.max||opts.global)assert.equal(f.status().opportunity.issue,opts.max?'LIMIT':'BUDGET');
    else assert.equal(f.status().opportunity,undefined);
  }
});
test('no second exceptional review within one H1 even if Main creates another watch',async()=>{
  const a=line({...p,retest:false});const f=fixture({answers:[a,a]});
  await f.poll(0);await f.poll(1);await f.poll(2);await f.poll(3);
  assert.equal(f.prompts.length,2);assert.equal(f.status().opportunity.issue,'LIMIT');
});
for (const enableAuto of [false, true]) test(`8795 adapter: prior observation reaches Trader and Main only with Auto on; HOLD cannot submit (auto=${enableAuto})`,async t=>{
  let now=base+2000, main=0, trader=0, entered=0, auto=false;
  t.mock.method(Date,'now',()=>now);
  const client={model:'offline',async *stream({system,messages}){
    let text='Synthetic report';
    if(system.includes('You are the Trader Agent')){
      assert.ok(system.includes(entryAnalysisV34));
      assert.equal(system.includes('Previous observation'),trader++===1);
      text=hold.replace('FINAL_DECISION','TRADER_PROPOSAL');
    }
    if(system.startsWith('Synthesize')){
      assert.ok(messages.some(m=>JSON.stringify(m).includes('V3.4 entry review:')));
      assert.equal(JSON.stringify(messages).includes('Previous observation'),main===1);
      text=main++===0?line({...p,retest:false}):hold;
    }
    yield {type:'text',block:'0',text};yield {type:'finish',reason:'stop',usage:{inputTokens:1,outputTokens:1}};
  }};
  const {runner}=fullDesk({client,symbols:[symbol],analyzeOnStart:true,gate:{syncToH1:true},limitOrders:true,
    exposureReader:()=> 'FLAT',controller:{version:0,canAutoEntry:()=>auto,snapshot:()=>({emergencyStop:false})},
    audit:()=>{},emit:()=>{},submit:()=>{entered++},submitLimit:()=>{entered++},now:()=>now,
    budget:new AiBudgetGuard({maxRunsPerDay:3,maxTokensPerDay:1000},undefined,()=>new Date(now)),
    mt5:{async callTool(name){
      if(name==='mt5_poll_state')return {symbols:{[symbol]:{ok:true,h1_valid:true,h1_stale:false,tick_fresh:true,
        tick_time_utc:iso(now),fee_check:{status:'OK',unit_confirmed:true},problems:[],last_closed_h1_open_utc:iso(base-3600000)}}};
      if(name==='mt5_get_market_context')return contextFixture(symbol,now);
      if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol,now);
      if(name==='mt5_get_closed_candles')return series(now);
      throw Error('Unexpected tool');
    }}});
  auto=enableAuto; // Simulate activation only after the offline adapter starts disarmed.
  for(const n of [0,1]){now=base+n*quarter+2000;await runner.pollOnce();await runner.idle();}
  assert.deepEqual([main,trader,entered],enableAuto?[2,2,0]:[1,1,0]);
  assert.equal(runner.analysisStatus()[0].holdStage,'AI_HOLD');
});

test('a permission change while reading an M15 bar discards the result',async()=>{
  const f=fixture({sample:now=>{f.revoke();return series(now);},answers:[line({...p,retest:false})]});
  await f.poll(0);await f.poll(1);assert.equal(f.status().opportunity,undefined);assert.equal(f.prompts.length,1);
});

test('no R/R gate: low reward/risk never vetoes, safety holds remain',()=>{
  const {agents}=createForexCatalog({agents:[],skills:[],notices:[]},'FLAT');
  const trader=agents.find(a=>a.name==='fx-trader-agent');
  for(const prompt of [entryAnalysisV34,trader.prompt]){
    assert.ok(!prompt.includes('at or above 1.3'));
    assert.ok(!prompt.includes('reach 1.3'));
    assert.match(prompt,/never a veto|not a veto/);
  }
  // Safety conditions unrelated to R/R stay in force.
  assert.match(trader.prompt,/Missing\/stale MT5 evidence, unknown existing-position risk or a failed risk check still means HOLD/);
  assert.match(entryAnalysisV34,/HOLD is reserved for safety only: stale\/missing\/blocking-gap data/);
  assert.match(entryAnalysisV34,/unknown or conflicting exposure/);
  assert.match(entryAnalysisV34,/failed or unverifiable risk check|failed\/unverifiable risk check/);
});
