// Offline only: compile tsconfig.build.json with --outDir .forex-desk/recovery-offline-build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForexDeskRunner } from '../.forex-desk/recovery-offline-build/forex/desk-runner.js';
import { AiBudgetGuard } from '../.forex-desk/recovery-offline-build/forex/ai-budget.js';
import { FOREX_AGENT_NAMES } from '../.forex-desk/recovery-offline-build/forex/catalog.js';
import { contextFixture, snapshotFixture } from './forex-context-fixture.mjs';

import { contextSession } from '../.forex-desk/recovery-offline-build/forex/market-context.js';

const btc = 'BTCUSDc';

test('compact context: one shared read at start and after expiry, actual clock catch-up required', async () => {
  for (const [symbol, lead] of [['EURUSDc',1], ['GBPUSDc',10], ['XAUUSDc',16]]) {
    let now = Date.parse('2026-12-21T00:08:13.919Z'), reads = 0;
    const session = contextSession({async callTool(name) {
      assert.equal(name, 'mt5_get_market_context');
      reads++;
      const target = now + lead;
      setTimeout(() => { now = target; }, 1);
      return Object.freeze(contextFixture(symbol, target));
    }}, symbol, () => now, undefined, true);
    for (const expected of [1,2]) {
      const target = now + lead;
      const contexts = await Promise.all(FOREX_AGENT_NAMES.map(() => session.load()));
      assert.equal(reads, expected);
      assert.equal(now, target);
      assert.ok(contexts.every(c => c && Date.parse(c.as_of_utc) === now && Date.parse(c.expires_utc) === now + 29000));
      assert.equal(session.issue(), undefined);
      now += 31000;
    }
  }
});

test('compact context: fail closed on frozen clock, excess lead, invalid lifetime and expiry during wait', async () => {
  const base = Date.parse('2026-12-21T00:08:13.919Z');
  for (const [enabled, lead, ttl, advance, reason] of [
    [true,1,29000,0,/1 ms .*FUTURE_AS_OF/], [false,1,29000,1,/FUTURE_AS_OF/],
    [true,17,29000,17,/FUTURE_AS_OF/], [true,1,30000,1,/FUTURE_AS_OF/],
    [true,0,30001,0,/INVALID_CONTEXT_TTL/], [true,0,-1,0,/INVALID_CONTEXT_TTL/],
    [true,1,2,4,/hết hạn/],
  ]) {
    let now = base;
    const raw = contextFixture(btc, base + lead);
    raw.expires_utc = new Date(base + lead + ttl).toISOString();
    const session = contextSession({async callTool() {
      setTimeout(() => { now += advance; }, 1);
      return raw;
    }}, btc, () => now, undefined, enabled);
    assert.equal(await session.load(), null);
    assert.equal(session.issue(), 'DATA_HOLD');
    assert.match(session.dataReason(), reason);
    assert.equal(session.retryable(), false);
  }
});

test('aborting a compact context wait cannot publish data to any parallel reader', async () => {
  const cancel = new AbortController();
  let now = Date.parse('2026-12-21T00:08:13.919Z'), reads = 0;
  const session = contextSession({async callTool() {
    reads++;
    setTimeout(() => { now++; cancel.abort(); }, 1);
    return contextFixture(btc, now+1);
  }}, btc, () => now, undefined, true);
  const values = await Promise.all([session.load(cancel.signal),session.load()]);
  assert.deepEqual(values, [null,null]);
  assert.equal(session.issue(),'DATA_HOLD');
  assert.equal(await session.load(),null);
  assert.equal(reads,1);
});

test('an in-flight context refresh cannot undo a concurrent tick failure', async () => {
  let now = Date.parse('2026-12-19T09:35:08Z');
  let reads = 0, release, stops = 0;
  const session = contextSession({async callTool(name) {
    if (name === 'mt5_get_tick') return {symbol:btc, ...snapshotFixture(btc, now+64).tick, fresh:false};
    if (++reads === 1) return contextFixture(btc, now);
    return new Promise(resolve => { release = resolve; });
  }}, btc, () => now, () => stops++);
  await session.load();
  now += 31000;
  const readers = FOREX_AGENT_NAMES.map(() => session.load());
  await session.tools.callTool('mt5_get_tick', {symbol:btc});
  release(contextFixture(btc, now));
  assert.ok((await Promise.all(readers)).every(value => value === null));
  assert.equal(await session.load(), null);
  assert.equal(session.issue(), 'DATA_HOLD');
  assert.equal(session.retryable(), true);
  assert.match(session.dataReason(), /đi trước/);
  assert.equal(stops, 1);
  assert.equal(reads, 2);
});

test('H1/H4 rollover invalidates old evidence; new session reads the new frames', async () => {
  let now = Date.parse('2026-12-19T11:59:58Z');
  const bridge = {async callTool() {return contextFixture(btc, now);}};
  const make = () => contextSession(bridge, btc, () => now);
  const old = make();
  const first = await old.load();
  now += 31000;
  assert.equal(await old.load(), null);
  assert.match(old.dataReason(), /H4\/H1/);
  assert.equal(old.retryable(), true);
  const fresh = await make().load();
  for (const tf of ['H1','H4']) assert.notEqual(fresh.regime[tf].as_of_utc, first.regime[tf].as_of_utc);
});
function fixture({symbols = [btc], fault = 'snapshot', repeat = false, runs = 12, cap = 6, verifiedAnalysisClock, ahead = 1, catchUpDelay = 0, recoveryWindowMs, duringAnalysis} = {}) {
  const requests = [];
  const state = {now: Date.parse('2026-12-19T09:35:08Z'), permission: 0, emergency: false, fresh: true,
    fee: {status:'OK', unit_confirmed:true}};
  const budget = new AiBudgetGuard({maxRunsPerDay: runs, maxTokensPerDay: 5000});
  const events = [], calls = [], contexts = [], signals = [];
  const runner = new ForexDeskRunner({
    now: () => state.now, symbols, requiredAgents: FOREX_AGENT_NAMES, analyzeOnStart: true,
    allowDataRecovery: () => !state.emergency, permissionVersion: () => state.permission,
    budget, gate: {maxCallsPerUtcDay: cap}, emit: e => events.push(e), verifiedAnalysisClock, recoveryWindowMs,
    mt5: {async callTool(name, args) {
      const {symbol} = args;
      requests.push([name, args.verified_analysis_clock]);
      if (name === 'mt5_calculate_position_size') return {decision:'HOLD', approved:false};
      const at = new Date(state.now).toISOString();
      if (name === 'mt5_poll_state') return {symbols: Object.fromEntries(symbols.map(s => [s, {
        ok: true, problems: [], tick_fresh: state.fresh, tick_time_utc: at, h1_valid: true, h1_stale: false,
        last_closed_h1_open_utc: '2026-12-19T08:00:00Z', fee_check: state.fee,
      }]))};
      if (name === 'mt5_get_market_context') {
        contexts.push(symbol);
        if (fault === 'initial' && contexts.length === 1) return {schema_version:1, status:'UNAVAILABLE', reason:'TICK_INVALID'};
        return contextFixture(symbol, state.now);
      }
      const snap = snapshotFixture(symbol, state.now);
      if (fault.startsWith('stamp-')) {
        assert.equal(name,'mt5_get_tick');
        const lead = typeof ahead === 'number' ? ahead : ahead[symbol];
        const target = state.now + lead;
        if (fault==='stamp-ok' || fault==='stamp-stale') setTimeout(()=>{state.now=Math.max(state.now,target)},catchUpDelay);
        if (fault==='stamp-stale') snap.tick.time_utc=new Date(state.now-29999).toISOString();
        if (fault==='stamp-future') snap.tick.time_utc=new Date(target).toISOString();
        return Object.freeze({symbol,...snap.tick,as_of_utc:new Date(target).toISOString()});
      }
      if (fault === 'envelope' || fault === 'frozen') {
        snap.as_of_utc = new Date(state.now + ahead).toISOString();
        if (fault === 'envelope') setTimeout(() => { state.now += ahead; }, catchUpDelay);
        return snap;
      }
      snap.analysis_allowed = false;
      snap.tick.fresh = false;
      snap.tick.time_utc = new Date(state.now + 64).toISOString();
      if (fault === 'wrong') snap.symbol = 'OTHER';
      if (name === 'mt5_get_market_snapshot') return snap;
      if (name === 'mt5_get_tick') return {symbol, as_of_utc:at, ...snap.tick};
      throw Error('unexpected tool: ' + name);
    }},
    async analyze(prompt, signal, progress, tools) {
      const symbol = symbols.find(s => prompt.includes(s));
      calls.push(symbol);
      signals.push(signal);
      if (duringAnalysis) await duringAnalysis(state, runner, calls.length);
      if (fault === 'clock-routing') {
        await tools.callTool('mt5_calculate_position_size', {symbol, side:'buy', entry_price:10, stop_loss_price:9}, signal);
      }
      const stamp = fault.startsWith('stamp-');
      if ((stamp || symbol === btc) && fault !== 'initial' && (repeat || calls.filter(s => s === symbol).length === 1)) {
        await tools.callTool(stamp || fault === 'tick' ? 'mt5_get_tick' : 'mt5_get_market_snapshot', {symbol}, signal);
        if (fault === 'throw') signal.throwIfAborted();
        // Simulate an engine finishing even after cancellation. No result may escape this turn.
      }
      return {agents: FOREX_AGENT_NAMES, status:'completed', usage:{inputTokens:10, outputTokens:2},
        answer:`FINAL_DECISION: ${JSON.stringify({symbol, decision:'HOLD'})}`};
    },
  });
  async function poll(ms = 10000) { state.now += ms; await runner.pollOnce(); await runner.idle(); }
  return {state, budget, events, calls, contexts, signals, runner, poll, requests};
}

for (const mode of ['stale tick', 'expired poll', 'persistent']) {
  test(`XAUUSDc at AI completion: ${mode} is a data hold, not a fee failure`, async () => {
    const f = fixture({symbols: ['XAUUSDc'], async duringAnalysis(state, runner, turn) {
      if (turn > 1 && mode !== 'persistent') return;
      if (mode === 'expired poll') { state.now += 31000; return; }
      state.fresh = false;
      await runner.pollOnce();
      state.fresh = true;
    }});
    await f.poll(0);
    const m = f.runner.analysisStatus()[0];
    assert.equal(m.result.displayStatus, 'DATA_HOLD');
    assert.match(m.result.dataReason, /tick|cũ/i);
    assert.equal(m.feeIssue, null);
    assert.equal(m.recovery, 'queued');
    assert.equal(f.runner.recentSignals().length, 0);
    await f.poll(5000);
    assert.equal(f.calls.length, 1);
    await f.poll(5000);
    await f.poll();
    assert.equal(f.budget.snapshot().runs, 2);
    assert.equal(f.requests.some(([name]) => name === 'mt5_calculate_position_size'), false);
    const starts = f.events.filter(e => e.type === 'analysis-started');
    assert.equal(starts.length, 2);
    assert.notEqual(starts[0].cycle_id, starts[1].cycle_id);
    if (mode === 'persistent') {
      assert.equal(f.runner.analysisStatus()[0].recovery, 'exhausted');
      assert.equal(f.runner.recentSignals().length, 0);
    } else {
      assert.equal(f.runner.analysisStatus()[0].result.displayStatus, 'HOLD');
      assert.deepEqual(f.runner.recentSignals().map(e => e.signal.cycle_id), [starts[1].cycle_id]);
    }
  });
}

for (const [label, fee, reason] of [
  ['missing', undefined, /fee check unavailable/],
  ['unconfirmed', {status:'OK', unit_confirmed:false}, /fee check unavailable/],
  ['rejected', {status:'BLOCKED', reason:'currency mismatch'}, /currency mismatch/],
]) test(`XAUUSDc at AI completion: ${label} fee on fresh poll still blocks`, async () => {
  const f = fixture({symbols: ['XAUUSDc'], async duringAnalysis(state, runner) {
    state.fee = fee;
    await runner.pollOnce();
  }});
  await f.poll(0);
  const [event] = f.runner.recentSignals();
  assert.equal(event.signal.displayStatus, 'BLOCKED');
  assert.match(event.signal.reasons.join(' '), reason);
  assert.equal(event.signal.volume, null);
  assert.equal(f.runner.analysisStatus()[0].recovery, undefined);
  assert.equal(f.events.some(e => e.type === 'recovery'), false);
});

test('BTC +5ms and ETH +3ms wait in parallel without replaying either analysis', async()=>{
  const symbols=[btc,'ETHUSDc'];
  const f=fixture({symbols,fault:'stamp-ok',verifiedAnalysisClock:true,ahead:{BTCUSDc:5,ETHUSDc:3},catchUpDelay:15});
  await f.poll(0); await f.poll();
  assert.deepEqual(f.calls.slice().sort(),symbols);
  assert.equal(f.requests.filter(([n,opt])=>n==='mt5_get_tick' && opt).length,2);
  assert.deepEqual(f.runner.analysisStatus().map(m=>m.result.displayStatus),['HOLD','HOLD']);
  assert.equal(f.events.filter(e=>e.type==='signal' && e.signal.final==='HOLD').length,2);
  assert.equal(f.events.some(e=>e.type==='recovery'),false);
  assert.equal(f.budget.snapshot().runs,2);
});
for(const ahead of [10,20,50,100]) test(`tick envelope +${ahead}ms must actually catch up`,async()=>{
  const f=fixture({fault:'stamp-ok',ahead,verifiedAnalysisClock:true});
  await f.poll(0);
  assert.equal(f.runner.analysisStatus()[0].result.displayStatus,'HOLD');
  assert.equal(f.signals[0].aborted,false);
});
for(const [fault,ahead,opt,reason] of [['stamp-frozen',101,true,'FUTURE_AS_OF'],['stamp-frozen',3,undefined,'FUTURE_AS_OF'],['stamp-future',5,true,'FUTURE_TICK'],['stamp-stale',5,true,'30 giây']]) {
  test(`${fault} +${ahead}ms must hold, opt in: ${!!opt}`,async()=>{
    const f=fixture({fault,ahead,verifiedAnalysisClock:opt}); await f.poll(0);
    const m=f.runner.analysisStatus()[0];
    assert.equal(m.result.displayStatus,'DATA_HOLD');assert.ok(m.result.dataReason.includes(reason));
    assert.equal(f.events.some(e=>e.type==='signal'),false);
    if(reason==='FUTURE_AS_OF')assert.equal(m.recovery,undefined);
  });
}
for(const mode of ['success','persistent','expired','revoked','budget']) test(`tick envelope recovery: ${mode}`,async()=>{
  const f=fixture({fault:'stamp-frozen',ahead:5,verifiedAnalysisClock:true,recoveryWindowMs:180000,repeat:mode==='persistent',runs:mode==='budget'?1:12});
  const status=()=>f.runner.analysisStatus()[0];
  await f.poll(0); assert.equal(status().recovery,'queued'); assert.equal(f.signals[0].aborted,true);
  await f.poll(9999); assert.equal(f.calls.length,1);
  if(mode==='revoked')f.state.permission++;
  await f.poll(mode==='expired'?170002:1); await f.poll();
  const retry=mode==='success'||mode==='persistent';
  assert.equal(f.calls.length,retry?2:1);assert.equal(f.contexts.length,f.calls.length);
  assert.equal(f.budget.snapshot().runs,f.calls.length);
  assert.equal(f.events.filter(e=>e.type==='signal').length,mode==='success'?1:0);
  assert.equal(f.events.filter(e=>e.type==='recovery'&&e.reason==='queued').length,1);
  if(mode==='persistent')assert.equal(status().recovery,'exhausted');
  if(mode==='expired')assert.equal(status().recovery,'expired');
  if(mode==='revoked')assert.equal(status().recovery,'cancelled');
  if(mode==='success')assert.equal(status().recovery,undefined);
});

test('only an opted-in snapshot whose envelope actually catches up may pass', async () => {
  const cases = [
    // +2 ms envelope: the first wait timer wakes before the fake clock catches up 20 ms later.
    {fault:'envelope', enabled:true, ahead:2, catchUpDelay:20, expected:'HOLD'},
    {fault:'envelope', enabled:true, ahead:1000, catchUpDelay:20, expected:'HOLD'},
    {fault:'envelope', enabled:true, ahead:2000, catchUpDelay:20, expected:'HOLD'},
    {fault:'envelope', enabled:true, ahead:2001, catchUpDelay:20, expected:'DATA_HOLD'},
    {fault:'envelope', enabled:undefined, ahead:2, catchUpDelay:20, expected:'DATA_HOLD'},
    {fault:'frozen', enabled:true, expected:'DATA_HOLD'},
  ];
  for (const {fault, enabled, ahead, catchUpDelay, expected} of cases) {
    const label = `${fault} +${ahead ?? 1}ms enabled=${!!enabled}`;
    const f = fixture({fault, verifiedAnalysisClock:enabled, ahead, catchUpDelay});
    await f.poll(0);
    const result = f.runner.analysisStatus()[0].result;
    assert.equal(result.displayStatus, expected, label);
    if (expected === 'DATA_HOLD') assert.match(result.dataReason, /FUTURE_AS_OF/, label);
    assert.equal(f.calls.length, 1, label);
  }
});

test('specific snapshot refusals stay blocked without echoing broker text or requesting AI retries', async () => {
  const now = Date.parse('2026-12-19T09:35:08Z');
  for (const code of ['SPREAD_LIMIT', 'M15_STALE', 'TICK_MISMATCH', 'FUTURE_TICK', 'UPSTREAM_HOLD']) {
    const snap = snapshotFixture(btc, now);
    snap.analysis_allowed = false;
    snap.hold_reasons = ['private broker text'];
    if (code === 'SPREAD_LIMIT') {snap.tick.spread_points = 101; snap.limits_points = {max_spread:100};}
    if (code === 'M15_STALE') snap.timeframes.M15.quality.stale = true;
    if (code === 'TICK_MISMATCH') Object.assign(snap.tick,{fresh:false,problems:['inconsistent tick timestamps']});
    if (code === 'FUTURE_TICK') Object.assign(snap.tick,{fresh:false,age_seconds:-.0004});
    const session = contextSession({async callTool(name) {return name === 'mt5_get_market_context' ? contextFixture(btc, now) : snap;}}, btc, () => now);
    await session.load();
    await session.tools.callTool('mt5_get_market_snapshot',{symbol:btc});
    assert.equal(session.issue(), 'DATA_HOLD');
    assert.equal(session.retryable(), false);
    assert.ok(session.dataReason().includes(code));
    assert.doesNotMatch(session.dataReason(), /private broker text/);
  }
});

for (const enabled of [undefined, true]) test(`clock routing, opt in: ${!!enabled}`, async () => {
  for (const fault of ['clock-routing', 'tick']) {
    const f = fixture({fault, verifiedAnalysisClock:enabled});
    await f.poll(0);
    assert.deepEqual(f.requests, [
      ['mt5_poll_state', enabled], ['mt5_get_market_context', enabled],
      ...(fault === 'tick' ? [['mt5_get_tick', enabled]] : [
        ['mt5_calculate_position_size', undefined], ['mt5_get_market_snapshot', enabled],
      ]),
    ]);
    // Opt-in must never turn a still-future quote into a valid quote in TypeScript.
    assert.equal(f.runner.analysisStatus()[0].result.displayStatus, 'DATA_HOLD');
  }
});

for (const fault of ['snapshot', 'tick', 'throw']) test(`fresh session after ${fault}; never reuse old output`, async () => {
  const f = fixture({fault});
  await f.poll(0);
  assert.equal(f.signals[0].aborted, true);
  assert.equal(f.events.some(e => e.type === 'signal'), false);
  assert.match(f.runner.analysisStatus()[0].result.dataReason, /đi trước/);
  await f.poll(9000);
  assert.equal(f.calls.length, 1);
  f.state.fresh = false;
  await f.poll();
  assert.equal(f.calls.length, 1);
  f.state.fresh = true;
  await f.poll();
  const starts = f.events.filter(e => e.type === 'analysis-started');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].cycle_id, starts[1].cycle_id);
  assert.equal(f.contexts.length, 2);
  assert.equal(f.signals[1].aborted, false);
  assert.deepEqual(f.events.filter(e => e.type === 'signal').map(e => e.signal.cycle_id), [starts[1].cycle_id]);
  assert.equal(f.budget.snapshot().runs, 2);
});

test('failed preflight only rechecks data; no AI charge before valid context', async () => {
  const f = fixture({fault:'initial'});
  await f.poll(0);
  assert.equal(f.budget.snapshot().runs, 0);
  await f.poll();
  assert.equal(f.contexts.length, 2);
  assert.equal(f.calls.length, 1);
});

test('a persistent failure cannot loop or cancel another symbol', async () => {
  const symbols = [btc, 'EURUSDc', 'GBPUSDc', 'XAUUSDc'];
  const f = fixture({symbols, repeat:true});
  await f.poll(0);
  for (let i=0; i<15; i++) await f.poll();
  assert.equal(f.calls.filter(s => s === btc).length, 2);
  assert.equal(f.budget.snapshot().runs, 5);
  assert.equal(f.events.filter(e => e.type === 'signal').length, 3);
  assert.equal(f.runner.analysisStatus()[0].result.displayStatus, 'DATA_HOLD');
});

for (const guard of ['permission','pause','emergency','stop','expired','budget','daily','wrong']) {
  test(`no automatic replay: ${guard}`, async () => {
    const f = fixture({runs:guard==='budget'?1:12, cap:guard==='daily'?1:6, fault:guard==='wrong'?'wrong':'snapshot'});
    await f.poll(0);
    if (guard === 'permission') f.state.permission++;
    if (guard === 'pause') { f.runner.paused = true; f.runner.paused = false; }
    if (guard === 'emergency') f.state.emergency = true;
    if (guard === 'stop') f.runner.stop();
    await f.poll(guard==='expired'?91000:10000);
    await f.poll();
    assert.equal(f.calls.length, 1);
    assert.equal(f.contexts.length, 1);
  });
}
