// Offline only. Conditional-force: fresh data + structure => Trader/Main must
// pick a direction; HOLD remains for safety blockers only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createForexCatalog, entryAnalysisV34, conditionalForceRule } from '../dist/forex/catalog.js';
import { deskPrompt } from '../dist/forex/desk-runner.js';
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
  assert.match(main, /Challenger\/preflight\/sizing rejection/);
});

const state = { ok: true, tick_time_utc: '2026-12-30T10:00:00Z', bid: 10, ask: 10.01,
  spread_points: 12, last_closed_h1_open_utc: '2026-12-30T09:00:00Z',
  h1_valid: true, h1_stale: false, tick_fresh: true, problems: [] };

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
