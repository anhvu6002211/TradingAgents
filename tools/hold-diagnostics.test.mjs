// Offline only: real runner, review, persistence and page; simulated tool and agent replies.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AiBudgetGuard } from '../dist/forex/ai-budget.js';
import { FOREX_AGENT_NAMES } from '../dist/forex/catalog.js';
import { DeskReview } from '../dist/forex/desk-review.js';
import { ForexDeskRunner } from '../dist/forex/desk-runner.js';
import { HoldDiagnosticsStore, makeDiagnosticRecord } from '../dist/forex/hold-diagnostics.js';
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from './forex-context-fixture.mjs';
import { dashboard } from './forex-web-fixture.mjs';

const now = Date.UTC(2026, 0, 5, 12, 14, 59);
const stamp = ms => new Date(now + ms).toISOString();
const holdAnswer = 'FINAL_DECISION: {"symbol":"SIM","decision":"HOLD","entry":null,"stop_loss":null,"take_profit":[]}';
function journal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desk-hold-diagnostics-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const file = join(dir,'hold-diagnostics.jsonl');
  return {file, store:new HoldDiagnosticsStore(file)};
}
function review(plan) {
  const team = new DeskReview();
  const reports = ['Decision: HOLD\nConfidence: 1%\nprivate prose', 'Bias: BUY\nView: SELL\nConfidence: 140%',
    'Decision: BUY\nConfidence: 85%', 'View: NEUTRAL', 'Bias: BULLISH', 'Bias: BEARISH',
    reportsFor(plan).traderReport,reportsFor(plan).challenger.report];
  FOREX_AGENT_NAMES.forEach((agent,i)=>{
    const run = i===7 ? riskRun : 'run-'+i;
    team.observe({run,ts:stamp(100*i),event:{type:'agent.started',agent}});
    team.observe({run,ts:stamp(100*i+70),event:{type:'agent.completed',report:reports[i]}});
  });
  assert.equal(team.summary().valid,true);
  return {...team.summary(),agentDiagnostics:team.diagnostics()};
}
async function cycle(diagnostics, {side, reason, failed, rejected, repeat, execution, stale}={}) {
  const events = [], calls = [];
  const plan = side==='SELL' ? ready('SIM','SELL',10,11) : ready('SIM');
  const runner = new ForexDeskRunner({
    symbols:['SIM'], requiredAgents:FOREX_AGENT_NAMES, now:()=>now, analyzeOnStart:true,
    budget:new AiBudgetGuard({maxRunsPerDay:3,maxTokensPerDay:100}), diagnostics,
    async emit(event) {
      events.push(event);
      if (event.type==='signal' && execution) { await Promise.resolve(); event.signal.execution = execution; }
    },
    mt5:{async callTool(name,args){
      calls.push(name);
      if (name==='mt5_poll_state') return {symbols:{SIM:{ok:true,fee_check:{status:'OK',unit_confirmed:true},
        h1_valid:true,h1_stale:false,tick_fresh:true,tick_time_utc:stamp(0),problems:[],
        last_closed_h1_open_utc:'2026-01-05T11:00:00Z',spread_points:1,bid:10,ask:10.01}}};
      if (name==='mt5_get_market_context') return contextFixture('SIM',stale ? now-120000 : now);
      if (name==='mt5_get_market_snapshot') return snapshotFixture('SIM',now);
      if (name==='mt5_calculate_position_size') {
        if (rejected && calls.filter(n=>n===name).length===2) return {decision:'HOLD',approved:false,
          checks:[{check:'spread',passed:false,detail:'spread 75 points (limit 25)'}],balance:123456,reasons:['private broker text']};
        return sized(args,now);
      }
      assert.fail(name);
    }},
    async analyze(_prompt,signal,_progress,tools) {
      if (side && !failed) await tools.callTool('mt5_calculate_position_size',sizeArgs(plan),signal,riskRun,plan.proposal_id);
      return {...review(plan), status:failed?'failed':'completed', failureCode:failed, usage:{inputTokens:2,outputTokens:1},
        answer:side ? 'FINAL_DECISION: '+JSON.stringify(plan) : (reason ? 'HOLD_REASON: '+reason+'\n':'')+holdAnswer};
    },
  });
  await runner.pollOnce(); await runner.idle();
  if (repeat) { assert.ok(runner.analyzeNow({symbol:'SIM'}).started); await runner.idle(); }
  return {signals:events.filter(e=>e.type==='signal').map(e=>e.signal),calls,events};
}

test('DeskReview → Main HOLD → JSONL → dashboard: reasons, explicit votes and rejected Trader',async t=>{
  const {file,store}=journal(t);
  const {signals}=await cycle(store,{reason:'WAIT_SETUP'});
  const snapshot=new HoldDiagnosticsStore(file).snapshot();
  assert.equal(snapshot.total_cycles,1);
  assert.equal(snapshot.decisions.HOLD,1);
  const [r]=snapshot.recent;
  assert.equal(r.cycle_id,signals[0].cycle_id);
  assert.equal(r.final_decision,'HOLD'); assert.equal(r.main.decision,'HOLD');
  assert.equal(r.first_blocking_layer,'AI_HOLD'); assert.equal(r.primary_hold_reason,'MARKET_NO_SETUP');
  assert.deepEqual(r.all_hold_reasons,['MARKET_NO_SETUP']); assert.deepEqual(r.execution.reason_codes,[]);
  assert.equal(r.market_snapshot.bid,10); assert.equal(r.paper_shadow.available,false);
  assert.equal(r.agents.length,8); assert.equal(r.agents[0].duration_ms,70);
  assert.equal(r.agents[0].confidence,0.01); assert.equal(r.agents[2].confidence,0.85);
  assert.equal(r.agents[1].decision,undefined); assert.equal(r.agents[1].confidence,undefined);
  assert.equal(r.agents[6].decision,'BUY'); assert.equal(r.agents[7].decision,undefined);
  assert.equal(r.main.consensus_required,null); assert.equal(snapshot.hold_by_agent[FOREX_AGENT_NAMES[0]],1);
  assert.ok(r.rejected.some(p=>p.source==='fx-trader-agent' && p.decision==='BUY'));
  const text=readFileSync(file,'utf8'); assert.doesNotMatch(text,/private prose|FINAL_DECISION|undefined/);
  assert.equal(text.trim().split(/\r?\n/).length,1);
  const {metadata,...body}=JSON.parse(text);
  assert.equal(metadata.record_sha256,createHash('sha256').update(JSON.stringify(body)).digest('hex'));
  const d=dashboard();
  await d.send({diagnostics:snapshot,markets:[],positions:[],signals:[],paused:true,tradingEnabled:false,
    autoTrade:false,autoPositionManagement:false,emergencyStop:false});
  assert.match(d.el('hold-diagnostics-summary').textContent,/100\.0%/);
  assert.ok(d.el('hold-diagnostics-cycles').textContent.includes(r.cycle_id));
  assert.match(d.el('hold-diagnostics-cycles').textContent,/WAIT_SETUP/); assert.deepEqual(d.posts,[]);
});

test('no explicit setup reason → unknown, including duplicate; damaged history does not hide later cycles',async t=>{
  const {file,store}=journal(t);
  await cycle(store,{repeat:true});
  const [a,b]=store.recent();
  assert.notEqual(a.cycle_id,b.cycle_id); assert.equal(a.duplicate,true);
  assert.equal(a.primary_hold_reason,'NOT_PROVIDED');
  appendFileSync(file,'bad line\n'+JSON.stringify({...a,cycle_id:'tampered'})+'\n');
  await cycle(store,{reason:'LOW_NET_RR'});
  const s=new HoldDiagnosticsStore(file).snapshot();
  assert.equal(s.skipped,2); assert.equal(s.total_cycles,3); assert.equal(s.recent[0].primary_hold_reason,'RR_REJECTED');
});

test('failure with valid-looking BUY produces exactly one error, no signal and no sizing',async t=>{
  const {store}=journal(t);
  const {signals,calls,events}=await cycle(store,{side:'BUY',failed:'MAIN_PROVIDER'});
  assert.equal(signals.length,0); assert.ok(!calls.includes('mt5_calculate_position_size'));
  const s=store.snapshot(); assert.equal(s.total_cycles,1); assert.equal(s.errors,1); assert.equal(s.decisions.HOLD,0);
  assert.equal(s.recent[0].failure_code,'MAIN_PROVIDER'); assert.equal(s.recent[0].final_decision,null);
  assert.equal(s.recent[0].cycle_id,events.find(e=>e.type==='analysis-started').cycle_id);
});

test('precheck passed and sizing rejected: only risk rejects, no raw broker payload',async t=>{
  const {store,file}=journal(t);
  await cycle(store,{side:'BUY',rejected:true});
  const [r]=store.recent(); assert.equal(r.main.decision,'BUY'); assert.equal(r.final_decision,'HOLD');
  assert.equal(r.risk.prechecks[0].matches,true); assert.equal(r.risk.decision,'REJECTED');
  assert.equal(r.first_blocking_layer,'SIZING'); assert.equal(r.primary_hold_reason,'RISK_REJECTED');
  assert.equal(r.filters.find(f=>f.layer==='signal-validator').passed,true);
  assert.ok(r.all_hold_reasons.includes('SPREAD_REJECTED')); assert.deepEqual(r.execution.reason_codes,[]);
  assert.doesNotMatch(readFileSync(file,'utf8'),/private broker|123456/);
});

test('async entry outcome is observed without changing BUY or SELL; broken diagnostics cannot suppress a signal',async t=>{
  const {store}=journal(t);
  for(const [side,execution] of [['BUY','DISABLED'],['SELL','PAPER_OPEN']]) {
    const {signals}=await cycle(store,{side,execution}); const [r]=store.recent();
    assert.equal(signals[0].final,side); assert.equal(r.final_decision,side);
    assert.equal(r.execution.decision,execution); assert.equal(r.paper_shadow.available,side==='SELL');
    assert.equal(r.risk.decision,'APPROVED'); assert.equal(r.primary_hold_reason,null);
  }
  const {signals}=await cycle({append(){throw Error('offline');}},{side:'SELL'});
  assert.equal(signals[0].final,'SELL');
});

test('data issue before analysis does not manufacture agent, validator or risk results',async t=>{
  const {store}=journal(t); await cycle(store,{stale:true}); const [r]=store.recent();
  assert.equal(r.first_blocking_layer,'DATA'); assert.equal(r.main.available,false);
  assert.deepEqual(r.agents,[]); assert.deepEqual(r.filters.map(f=>f.layer),['DATA']);
  assert.equal(r.risk.available,false); assert.equal(r.execution.available,false);
});

test('route-level reason codes map to a primary cause instead of NOT_PROVIDED', () => {
  const state = {ok:true, tick_time_utc:stamp(0), bid:10, ask:10.01, spread_points:1,
    last_closed_h1_open_utc:'2026-01-05T11:00:00Z', h1_valid:true, h1_stale:false, tick_fresh:true};
  const record = extra => makeDiagnosticRecord({cycleId:'c-'+Math.random(), symbol:'BTCUSDc',
    state, at:stamp(0), final:'HOLD', stage:'AI_HOLD', ...extra});
  assert.equal(record({marketReason:'BREAK_ABOVE', limitReason:'NO_LEVEL'}).primary_hold_reason, 'WAIT_CONFIRMATION');
  assert.equal(record({marketReason:'BREAK_BELOW'}).primary_hold_reason, 'WAIT_CONFIRMATION');
  assert.equal(record({limitReason:'NO_LEVEL'}).primary_hold_reason, 'MARKET_NO_SETUP');
  assert.equal(record({marketReason:'NO_STOP'}).primary_hold_reason, 'MARKET_NO_SETUP');
  assert.equal(record({}).primary_hold_reason, 'NOT_PROVIDED');
});

test('Trader setup states are measured separately; WAITING stays HOLD and unexecuted', t => {
  const {store} = journal(t);
  const state = {ok:true, tick_time_utc:stamp(0), bid:10, ask:10.01, spread_points:1,
    last_closed_h1_open_utc:'2026-01-05T11:00:00Z', h1_valid:true, h1_stale:false, tick_fresh:true};
  const record = extra => makeDiagnosticRecord({cycleId:'s-'+Math.random(), symbol:'EURUSDc',
    state, at:stamp(0), stage:'AI_HOLD', ...extra});
  const noSetup = record({final:'HOLD', trader:'HOLD'});
  assert.equal(noSetup.setup_state, 'NO_SETUP');
  assert.equal(noSetup.waiting_conditions, null);
  const waiting = record({final:'HOLD', trader:'BUY', traderStatus:'CONDITIONAL', traderConditions:2,
    marketReason:'WAIT_CONFIRMATION'});
  assert.equal(waiting.setup_state, 'WAITING');
  assert.equal(waiting.waiting_conditions, 2);
  assert.equal(waiting.final_decision, 'HOLD');
  assert.equal(waiting.execution.decision, undefined);
  const watch = record({final:'HOLD', trader:'SELL', traderStatus:'WATCHLIST', traderConditions:1});
  assert.equal(watch.setup_state, 'WAITING');
  const readyState = record({final:'BUY', trader:'BUY', traderStatus:'READY_TO_EXECUTE', traderConditions:0});
  assert.equal(readyState.setup_state, 'READY');
  assert.equal(record({final:'HOLD'}).setup_state, null);
  for (const r of [noSetup, waiting, watch, readyState]) store.append(r);
  const summary = store.summary();
  assert.deepEqual({...summary.setup_states}, {NO_SETUP:1, WAITING:2, READY:1});
  assert.equal(summary.waiting_cycles, 2);
});
