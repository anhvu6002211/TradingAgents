// Offline only. Conditional-force: fresh data + structure => Trader/Main must
// pick a direction; HOLD remains for safety blockers only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createForexCatalog, entryAnalysisV34, conditionalForceRule } from '../dist/forex/catalog.js';
import { deskPrompt, ForexDeskRunner } from '../dist/forex/desk-runner.js';
import { AiBudgetGuard } from '../dist/forex/ai-budget.js';
import { ready, reportsFor, sizeArgs, riskRun, contextFixture, snapshotFixture, sized } from './forex-context-fixture.mjs';
import { makeDiagnosticRecord } from '../dist/forex/hold-diagnostics.js';
import { buildCycleSnapshot } from '../dist/forex/snapshot-recorder.js';

test('prompts force direction when eligible, HOLD only for safety', () => {
  const { agents } = createForexCatalog({ agents: [], skills: [], notices: [] }, 'FLAT');
  const trader = agents.find(a => a.name === 'fx-trader-agent');
  for (const prompt of [conditionalForceRule, entryAnalysisV34, trader.prompt]) {
    assert.match(prompt, /MUST propose the best-supported direction as READY_TO_EXECUTE/);
    assert.match(prompt, /Waiting for an M15 confirmation close, a retest/);
    assert.match(prompt, /HOLD is reserved for safety only/);
    assert.match(prompt, /no justifiable structural stop/);
    assert.ok(!prompt.includes('No trade quota'));
    assert.ok(!prompt.includes('at or above 1.3')); // R/R gate stays removed
  }
  assert.match(trader.prompt, /imminent high-impact scheduled event inside the expected holding horizon is a safety blocker/);
  assert.match(trader.prompt, /Missing\/stale MT5 evidence, unknown existing-position risk or a failed risk check still means HOLD/);
  const main = deskPrompt('BTCUSDc', 'new closed H1 candle', {
    ok: true, tick_time_utc: '2026-12-30T10:00:00Z', bid: 10, ask: 10.01,
    spread_points: 12, last_closed_h1_open_utc: '2026-12-30T09:00:00Z',
    h1_valid: true, h1_stale: false, tick_fresh: true, problems: [],
  }, '2026-12-30T10:00:00Z');
  assert.match(main, /Main must not HOLD a READY_TO_EXECUTE Trader proposal for pure confirmation-waiting/);
  assert.match(main, /missing MARKET_REASON label/);
  assert.match(entryAnalysisV34, /independently assess MARKET/);
  assert.match(main, /Challenger\/preflight\/sizing rejection/);
});

const state = { ok: true, tick_time_utc: '2026-12-30T10:00:00Z', bid: 10, ask: 10.01,
  spread_points: 12, last_closed_h1_open_utc: '2026-12-30T09:00:00Z',
  h1_valid: true, h1_stale: false, tick_fresh: true, problems: [] };

test('Trader proposes before sizing; only Challenger has the sizing tool', () => {
  const {agents}=createForexCatalog({agents:[],skills:[],notices:[]},'FLAT');
  const trader=agents.find(a=>a.name==='fx-trader-agent');
  const challenger=agents.find(a=>a.name==='fx-risk-challenger');
  assert.match(trader.prompt,/You propose BEFORE sizing/);
  assert.ok(!trader.tools.includes('mt5_calculate_position_size'));
  assert.ok(challenger.tools.includes('mt5_calculate_position_size'));
  assert.match(challenger.prompt,/on that exact proposal before giving a verdict/);
  assert.match(deskPrompt('BTCUSDc','test',state,state.tick_time_utc),/Pending sizing is not a rejection/);
});

for (const [variant,expected,finalCheck] of [
  ['false veto',0,'NOT_CHECKED'],['real veto',1,'NOT_CHECKED'],['other id',1,'NOT_CHECKED'],
  ['limit only',2,'APPROVED'],['missing labels',2,'APPROVED'],['mixed verdict',1,'NOT_CHECKED'],
  ['omitted',1,'NOT_CHECKED'],['approved',2,'APPROVED'],['veto',1,'NOT_CHECKED'],
  ['failed',1,'NOT_CHECKED'],['final failure',2,'REJECTED'],['unknown',0,'NOT_CHECKED'],
  ['mixed',0,'NOT_CHECKED'],['duplicate',0,'NOT_CHECKED'],['no stop',0,'NOT_CHECKED'],
  ['conditional',0,'NOT_CHECKED'],['no proposal',0,'NOT_CHECKED'],['event',0,'NOT_CHECKED'],
]) test(`risk handoff: ${variant} preserves Main HOLD and cannot submit`, async()=>{
  const symbol='BTCUSDc',now=Date.parse(state.tick_time_utc)+1000;
  const team=Array.from({length:8},(_,i)=>`role${i}`);
  const plan={...ready(symbol),order_type:'MARKET'};
  if(variant==='no stop') delete plan.stop_loss;
  if(variant==='conditional') plan.status='CONDITIONAL';
  const calls=[],signals=[],diagnostics=[];
  const runner=new ForexDeskRunner({symbols:[symbol],requiredAgents:team,now:()=>now,analyzeOnStart:true,
    budget:new AiBudgetGuard({maxRunsPerDay:10,maxTokensPerDay:1000}),limitOrders:true,
    diagnostics:{append:d=>diagnostics.push(d)},emit:e=>{if(e.type==='signal') signals.push(e.signal);},
    mt5:{async callTool(name,args){
      if(name==='mt5_poll_state')return {symbols:{[symbol]:{...state,fee_check:{status:'OK',unit_confirmed:true}}}};
      if(name==='mt5_get_market_context')return contextFixture(symbol,now);
      if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol,now);
      if(name!=='mt5_calculate_position_size')throw Error('unexpected tool');
      calls.push(args);
      if(variant==='failed'||(variant==='final failure'&&calls.length===2))return {decision:'HOLD',approved:false};
      return sized(args,now);
    }},async analyze(prompt,signal,progress,tools){
      const evidence=reportsFor(plan);
      if(['approved','veto','failed','final failure','real veto','other id','limit only','missing labels','mixed verdict'].includes(variant))
        await tools.callTool('mt5_calculate_position_size',sizeArgs(plan),signal,riskRun,plan.proposal_id);
      if(variant==='veto')evidence.challenger.report='RISK_VERDICT: {"proposal_id":"p1","verdict":"REJECTED"}';
      if(variant==='no proposal')evidence.traderReport='TRADER_PROPOSAL: '+JSON.stringify({symbol,decision:'HOLD'});
      const claimed=['false veto','real veto','other id','mixed verdict'].includes(variant);
      if(variant==='false veto')delete evidence.challenger;
      if(variant==='real veto'||variant==='other id'||variant==='mixed verdict') evidence.challenger.report=
        (variant==='mixed verdict'?'RISK_APPROVAL: p1\n':'')+'RISK_VERDICT: '+JSON.stringify({proposal_id:variant==='other id'?'p2':'p1',verdict:'REJECTED'});
      const extra=({mixed:'MARKET_REASON: HIGH_COST\n',duplicate:'HOLD_REASON: NO_STOP\n',event:'High-impact event\n'})[variant]??'';
      return {...evidence,agents:team,exposure:'FLAT',exposureAfter:variant==='unknown'?'UNKNOWN':'FLAT',
        status:'completed',usage:{inputTokens:1,outputTokens:1},
        answer:(claimed?'HOLD_REASON: CHALLENGER_REJECTED\nMARKET_REASON: CHALLENGER_REJECTED\nLIMIT_REASON: OUTSIDE_BOUNDS\n':
          variant==='limit only'?'LIMIT_REASON: OUTSIDE_BOUNDS\n':variant==='missing labels'?'':
          extra+'HOLD_REASON: RISK_UNVERIFIED\nWAIT_FOR: RISK_VERIFICATION\n')+'FINAL_DECISION: '+JSON.stringify({symbol,decision:'HOLD'})};
    }});
  await runner.pollOnce();await runner.idle();
  assert.deepEqual(calls,Array.from({length:expected},()=>sizeArgs(plan)));
  assert.equal(signals.length,1);const [s]=signals;
  assert.equal(s.final,'HOLD');assert.equal(s.ai.decision,'HOLD');assert.equal(s.volume,null);
  assert.equal(s.finalCheck.status,finalCheck);
  if(variant==='omitted')assert.equal(s.prechecks[0].matches,false);
  if(variant==='veto')assert.equal(s.prechecks[0].matches,true);
  assert.equal(diagnostics[0].main.decision,'HOLD');
  if(['false veto','other id','mixed verdict'].includes(variant)) {
    assert.equal(diagnostics[0].first_blocking_layer,'AI_HOLD');
    assert.ok(!JSON.stringify(diagnostics[0]).includes('CHALLENGER_REJECTED'));
  }
  if(variant==='real veto') {
    assert.equal(diagnostics[0].first_blocking_layer,'CHALLENGER');
    assert.equal(diagnostics[0].challenger_verdict,'REJECTED');
    assert.equal(diagnostics[0].risk.prechecks[0].matches,false);
    assert.equal(diagnostics[0].risk.prechecks[0].matchesTrader,true);
  }
  const reason = {'real veto':'CHALLENGER_REJECTED','false veto':'RISK_NOT_CHECKED','limit only':'MAIN_HOLD_AFTER_APPROVAL','missing labels':'MAIN_HOLD_AFTER_APPROVAL',omitted:'RISK_NOT_CHECKED',veto:'CHALLENGER_REJECTED',approved:'MAIN_HOLD_AFTER_APPROVAL',
    failed:'RISK_REJECTED','final failure':'RISK_REJECTED','no proposal':'RISK_NOT_CHECKED'}[variant];
  if (reason) assert.equal(diagnostics[0].primary_hold_reason,reason);
  assert.ok(!JSON.stringify(diagnostics[0]).includes('RISK_VERDICT:'));
});

test('diagnostics and snapshot record forced_directional', () => {
  const rec = makeDiagnosticRecord({ cycleId: 'c1', symbol: 'BTCUSDc', state,
    at: '2026-12-30T10:01:00Z', final: 'BUY', trader: 'BUY',
    traderStatus: 'READY_TO_EXECUTE', mainDecision: 'BUY', forcedDirectional: true,
    trigger: 'new closed H1 candle x' });
  assert.equal(rec.forced_directional, true);
  assert.equal(rec.setup_state, 'READY');
  const snap = buildCycleSnapshot({ cycleId: 'c1', symbol: 'BTCUSDc',
    trigger: 'new closed H1 candle x', recordedAt: '2026-12-30T10:01:00Z',
    final: 'BUY', forcedDirectional: true });
  assert.equal(snap.forced_directional, true);
  const plain = makeDiagnosticRecord({ cycleId: 'c2', symbol: 'BTCUSDc', state,
    at: '2026-12-30T11:01:00Z', final: 'HOLD', trader: 'HOLD', stage: 'DATA',
    dataReason: 'STALE_TICK tick not fresh' });
  assert.equal(plain.forced_directional, false);
  assert.equal(plain.primary_hold_reason, 'STALE_MARKET_DATA');
});
