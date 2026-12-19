// Offline only: compile tsconfig.build.json with --outDir .forex-desk/recovery-offline-build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForexDeskRunner } from '../.forex-desk/recovery-offline-build/forex/desk-runner.js';
import { AiBudgetGuard } from '../.forex-desk/recovery-offline-build/forex/ai-budget.js';
import { FOREX_AGENT_NAMES } from '../.forex-desk/recovery-offline-build/forex/catalog.js';
import { contextFixture, snapshotFixture } from './forex-context-fixture.mjs';

import { contextSession } from '../.forex-desk/recovery-offline-build/forex/market-context.js';

const btc = 'BTCUSDc';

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
function fixture({symbols = [btc], fault = 'snapshot', repeat = false, runs = 12, cap = 6} = {}) {
  const state = {now: Date.parse('2026-12-19T09:35:08Z'), permission: 0, emergency: false, fresh: true};
  const budget = new AiBudgetGuard({maxRunsPerDay: runs, maxTokensPerDay: 5000});
  const events = [], calls = [], contexts = [], signals = [];
  const runner = new ForexDeskRunner({
    now: () => state.now, symbols, requiredAgents: FOREX_AGENT_NAMES, analyzeOnStart: true,
    allowDataRecovery: () => !state.emergency, permissionVersion: () => state.permission,
    budget, gate: {maxCallsPerUtcDay: cap}, emit: e => events.push(e),
    mt5: {async callTool(name, {symbol}) {
      const at = new Date(state.now).toISOString();
      if (name === 'mt5_poll_state') return {symbols: Object.fromEntries(symbols.map(s => [s, {
        ok: true, problems: [], tick_fresh: state.fresh, tick_time_utc: at, h1_valid: true, h1_stale: false,
        last_closed_h1_open_utc: '2026-12-19T08:00:00Z', fee_check: {status:'OK', unit_confirmed:true},
      }]))};
      if (name === 'mt5_get_market_context') {
        contexts.push(symbol);
        if (fault === 'initial' && contexts.length === 1) return {schema_version:1, status:'UNAVAILABLE', reason:'TICK_INVALID'};
        return contextFixture(symbol, state.now);
      }
      const snap = snapshotFixture(symbol, state.now);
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
      if (symbol === btc && fault !== 'initial' && (repeat || calls.filter(s => s === btc).length === 1)) {
        await tools.callTool(fault === 'tick' ? 'mt5_get_tick' : 'mt5_get_market_snapshot', {symbol}, signal);
        if (fault === 'throw') signal.throwIfAborted();
        // Simulate an engine finishing even after cancellation. No result may escape this turn.
      }
      return {agents: FOREX_AGENT_NAMES, status:'completed', usage:{inputTokens:10, outputTokens:2},
        answer:`FINAL_DECISION: ${JSON.stringify({symbol, decision:'HOLD'})}`};
    },
  });
  async function poll(ms = 10000) { state.now += ms; await runner.pollOnce(); await runner.idle(); }
  return {state, budget, events, calls, contexts, signals, runner, poll};
}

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
