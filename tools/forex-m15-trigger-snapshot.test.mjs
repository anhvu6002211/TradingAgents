// Offline only: clock, candles, analyst reports and all ports are synthetic.
// Covers the M15 CONFIRMED trigger gates and the write-only snapshot recorder.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForexDeskRunner } from '../dist/forex/desk-runner.js';
import { AiBudgetGuard } from '../dist/forex/ai-budget.js';
import { BalancedAnalysisGate } from '../dist/forex/balanced-policy.js';
import { SnapshotRecorder, buildCycleSnapshot, classifyTrigger } from '../dist/forex/snapshot-recorder.js';
import { HoldDiagnosticsStore } from '../dist/forex/hold-diagnostics.js';
import { contextFixture, snapshotFixture, sized } from './forex-context-fixture.mjs';

const symbol = 'BTCUSDc', base = Date.UTC(2026, 11, 21, 17), iso = t => new Date(t).toISOString();
const quarter = 900000, closeSlot = now => Math.floor(now / quarter) * quarter;
const p = { symbol, side: 'BUY', low: 9.5, high: 10, invalidation: 9, retest: true, bars: 4 };
const hold = `FINAL_DECISION: ${JSON.stringify({ symbol, decision: 'HOLD' })}`;
const line = plan => `M15_WATCH: ${JSON.stringify(plan)}\n${hold}`;
const team = Array.from({ length: 8 }, (_, i) => `role${i}`);
function series(now, bar = {}, quality = {}) {
  const close = closeSlot(now);
  return { symbol, timeframe: 'M15', as_of_utc: iso(now),
    quality: { valid: true, stale: false, last_closed_close_utc: iso(close), ...quality },
    candles: [{ time_utc: iso(close - quarter), closed: true, open: 9.8, high: 11, low: 9.6, close: 10.2, ...bar }] };
}
function fixture({ answers = [line(p), hold], exposure = 'FLAT', sample = series, auto = true,
  snapshots, track = true } = {}) {
  let now = base + 2000;
  const prompts = [], events = [], snaps = [], diags = [];
  const runner = new ForexDeskRunner({ symbols: [symbol], requiredAgents: team, now: () => now,
    analyzeOnStart: true, trackOpportunities: () => track, limitOrders: true,
    autoEnabled: () => auto, modelLabel: () => 'gpt-test',
    snapshots: snapshots ?? { append: r => snaps.push(r) },
    diagnostics: { append: r => diags.push(r), snapshot: () => ({}) },
    gate: { syncToH1: true, maxCallsPerUtcDay: 100 },
    budget: new AiBudgetGuard({ maxRunsPerDay: 100, maxTokensPerDay: 100000 }, undefined, () => new Date(now)),
    emit: e => events.push(e), mt5: { async callTool(name, args) {
      if (name === 'mt5_poll_state') return { symbols: { [symbol]: { ok: true, h1_valid: true, h1_stale: false,
        tick_fresh: true, tick_time_utc: iso(now), fee_check: { status: 'OK', unit_confirmed: true },
        problems: [], bid: 10, ask: 10.01, spread_points: 12,
        last_closed_h1_open_utc: iso(Math.floor(now / 3600000) * 3600000 - 3600000) } } };
      if (name === 'mt5_get_market_context') return contextFixture(symbol, now);
      if (name === 'mt5_get_closed_candles') return sample(now);
      if (name === 'mt5_get_market_snapshot') return snapshotFixture(symbol, now);
      if (name === 'mt5_calculate_position_size') return sized(args, now);
      throw Error('Unexpected call');
    } }, async analyze(prompt) {
      prompts.push(prompt);
      return { answer: answers[prompts.length - 1] ?? hold, agents: team, exposure,
        exposureAfter: exposure, status: 'completed', usage: { inputTokens: 1, outputTokens: 1 } };
    } });
  return { runner, prompts, events, snaps, diags, status: () => runner.analysisStatus()[0],
    async poll(n, ms = 2000) { now = base + n * quarter + ms; await runner.pollOnce(); await runner.idle(); } };
}

test('M15 watch CONFIRMED triggers exactly one full cycle immediately, source recorded', async () => {
  const f = fixture();
  await f.poll(0); assert.equal(f.prompts.length, 1);
  assert.equal(f.status().opportunity.phase, 'WAIT_CLOSE');
  await f.poll(1); assert.equal(f.prompts.length, 1);
  assert.equal(f.status().opportunity.phase, 'WAIT_RETEST');
  await f.poll(2); await f.poll(2); await f.poll(3);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1], /fresh review after M15 confirmation/);
  const triggered = f.snaps.filter(s => s.trigger_source === 'M15_CONFIRMED');
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].symbol, symbol);
  assert.equal(triggered[0].model, 'gpt-test');
  assert.ok(triggered[0].prompt_sha256);
  assert.ok(triggered[0].context);
  assert.equal(f.diags.at(-1).trigger_source, 'M15_CONFIRMED');
  // Regular H1 cycle still runs on schedule.
  await f.poll(4); assert.equal(f.prompts.length, 3);
  assert.match(f.prompts[2], /new closed H1/);
});

test('INVALIDATED or EXPIRED watch never triggers', async () => {
  const invalid = fixture({ sample: now => series(now, { low: 8.9, close: 9.1 }) });
  await invalid.poll(0); await invalid.poll(1); await invalid.poll(2);
  assert.equal(invalid.prompts.length, 1);
  assert.equal(invalid.status().opportunity.phase, 'INVALIDATED');

  const expired = fixture({ answers: [line({ ...p, retest: false, bars: 1 }), hold],
    sample: now => series(now, { close: 9.8, high: 9.9 }) });
  await expired.poll(0); await expired.poll(1); await expired.poll(2);
  assert.equal(expired.prompts.length, 1);
  assert.equal(expired.status().opportunity.phase, 'EXPIRED');
});

test('auto off, occupied exposure and stale M15 data block the trigger, not the H1 cycle', async () => {
  const autoOff = fixture({ auto: false });
  await autoOff.poll(0); await autoOff.poll(1); await autoOff.poll(2); await autoOff.poll(3);
  assert.equal(autoOff.prompts.length, 1);
  await autoOff.poll(4); assert.equal(autoOff.prompts.length, 2);
  assert.match(autoOff.prompts[1], /new closed H1/);

  const occupied = fixture({ exposure: 'OCCUPIED' });
  await occupied.poll(0); await occupied.poll(1); await occupied.poll(2);
  assert.equal(occupied.prompts.length, 1);
  assert.equal(occupied.status().opportunity, undefined);

  const stale = fixture({ sample: now => series(now, {}, { stale: true }) });
  await stale.poll(0); await stale.poll(1); await stale.poll(2);
  assert.equal(stale.prompts.length, 1);
  assert.ok(!stale.snaps.some(s => s.trigger_source === 'M15_CONFIRMED'));
});

test('gate caps triggered reviews at one per symbol per 2 hours', () => {
  const gate = new BalancedAnalysisGate({ syncToH1: true, maxCallsPerUtcDay: 100 });
  const hour = 3600000;
  const at = (candle, now, close) => gate.shouldAnalyze({
    closedH1CandleTime: iso(candle), nowMs: now,
    ...(close ? { confirmedM15Close: close } : {}) });
  assert.equal(at(base - hour, base + 2000).reason, 'new-h1-candle');
  assert.equal(at(base - hour, base + quarter + 2000, base + quarter).reason, 'm15-review');
  assert.equal(at(base, base + hour + 2000).reason, 'new-h1-candle');
  // Second confirmation one hour later: inside the 2h cap, no triggered cycle.
  assert.equal(at(base, base + hour + quarter + 2000, base + hour + quarter).analyze, false);
  assert.equal(at(base + hour, base + 2 * hour + 2000).reason, 'new-h1-candle');
  // Two hours after the first triggered review: allowed again.
  assert.equal(at(base + hour, base + 2 * hour + quarter + 2000, base + 2 * hour + quarter).reason, 'm15-review');
});

test('snapshot records every cycle with inputs, outputs and decision; secrets scrubbed', async () => {
  const f = fixture();
  await f.poll(0);
  assert.equal(f.snaps.length, 1);
  const snap = f.snaps[0];
  assert.equal(snap.kind, 'cycle-snapshot');
  assert.equal(snap.final_decision, 'HOLD');
  assert.equal(snap.poll.spread_points, 12);
  assert.ok(snap.context.regime);
  assert.ok(snap.agents.answer.includes('M15_WATCH'));
  assert.ok(snap.prompt_text.includes('Read-only Forex desk run'));
  assert.ok(snap.prompt_versions.holdDiagnostics);

  const scrubbed = buildCycleSnapshot({ cycleId: 'x', symbol, trigger: 'new closed H1 candle t',
    recordedAt: iso(base), final: 'HOLD',
    context: { api_key: 'sk-live', account: { balance: 5, equity: 6 }, nested: { authorization: 'Bearer y' } },
    signal: { riskEngine: { approved: true, decision: 'RISK_APPROVED', volume: 0.1, balance: 5, reasons: [] } } });
  const text = JSON.stringify(scrubbed);
  assert.ok(!text.includes('sk-live') && !text.includes('Bearer y'));
  assert.equal(scrubbed.signal.risk_engine.volume, 0.1);
  assert.equal(scrubbed.signal.risk_engine.balance, undefined);
  assert.equal(classifyTrigger('fresh M15 range break 2026-12-26T10:00:00.000Z (review only, not an entry signal)'),
    'M15_RANGE_BREAK');
  assert.equal(classifyTrigger('phân tích ngay theo yêu cầu (H1 2026-12-26T10:00:00.000Z)'), 'MANUAL');
});

test('recorder is fail-open and rotation caps retention at two files', async () => {
  const broken = fixture({ snapshots: { append() { throw Error('disk full'); } } });
  await broken.poll(0);
  assert.equal(broken.prompts.length, 1);
  assert.equal(broken.status().result.final, 'HOLD');

  const dir = mkdtempSync(join(tmpdir(), 'snap-'));
  const file = join(dir, 'cycle-snapshots.jsonl');
  const recorder = new SnapshotRecorder(file, { maxBytes: 400 });
  for (let i = 0; i < 30; i++) assert.equal(recorder.append({ i, pad: 'x'.repeat(60) }), true);
  assert.equal(recorder.written, 30);
  assert.ok(existsSync(`${file}.1`));
  assert.ok(statSync(file).size <= 400 + 100);
  assert.ok(statSync(`${file}.1`).size <= 400 + 100);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.ok(lines.every(l => JSON.parse(l).pad.length === 60));

  const unwritable = new SnapshotRecorder(join(dir, 'missing-dir', 'x.jsonl'));
  assert.equal(unwritable.append({ a: 1 }), false);
  assert.equal(unwritable.writeErrors, 1);
});

test('diagnostics summary tallies trigger sources', async () => {
  const f = fixture();
  await f.poll(0); await f.poll(1); await f.poll(2);
  const dir = mkdtempSync(join(tmpdir(), 'diag-'));
  const store = new HoldDiagnosticsStore(join(dir, 'hold-diagnostics.jsonl'));
  for (const record of f.diags) store.append(record);
  const summary = store.summary();
  assert.equal(summary.trigger_sources.M15_CONFIRMED, 1);
  assert.equal(summary.trigger_sources.H1_CLOSE, 1);
});
