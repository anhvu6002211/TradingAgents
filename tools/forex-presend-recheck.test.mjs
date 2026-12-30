// Offline only: injected broker, paper entry, no transport or model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperAutoDesk } from '../dist/forex/auto-entry.js';
import { AutoTradingController } from '../dist/forex/auto-controller.js';
import { AiBudgetGuard } from '../dist/forex/ai-budget.js';
import { FOREX_AGENT_NAMES } from '../dist/forex/catalog.js';
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from './forex-context-fixture.mjs';

const now = Date.UTC(2026, 11, 31, 4, 25, 41);
const iso = ms => new Date(ms).toISOString();

// BTC 04:25 plan: entry 48479, SL 48164.25, TP 48640.54, approved volume 0.11.
// Sizing calls: 1 Challenger, 2 final, 3 original recheck, 4 quote recheck.
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'presend-recheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctrl = new AutoTradingController(join(dir, 'stop.json'));
  const audit = [], signals = [];
  let sizes = 0;
  const mt5 = { async callTool(name, args) {
    switch (name) {
      case 'mt5_poll_state': return { symbols: { BTCUSDc: {
        ok: true, fee_check: { status: 'OK', unit_confirmed: true }, h1_valid: true, h1_stale: false,
        tick_fresh: true, tick_time_utc: iso(now), problems: [], last_closed_h1_open_utc: '2026-12-30T21:00:00Z',
      } } };
      case 'mt5_get_market_context': return contextFixture(args.symbol, now);
      case 'mt5_get_market_snapshot': {
        const snap = snapshotFixture(args.symbol, now);
        snap.tick = { fresh: true, time_utc: iso(now + (options.snapshotLeadMs ?? 0)), bid: 48479, ask: 48480 };
        snap.as_of_utc = iso(now + (options.snapshotLeadMs ?? 0));
        return snap;
      }
      case 'mt5_get_open_positions':
        return { count: 0, positions: [], account_currency: 'VNC', unknown_risk_count: 0 };
      case 'mt5_calculate_position_size': {
        sizes++;
        const risk = { ...sized(args, now), volume: 0.11, account_currency: 'VNC', equity: 1000, balance: 1200,
          existing_known_risk: 0, positions_with_unknown_risk: 0,
          config: { costs_currency: 'VNC', per_trade_risk_pct: 0.01, max_total_risk_pct: 0.01 },
          sizing: { approved: true, volume: 0.11, estimated_risk: 10, combined_risk: 10, existing_risk: 0, allowed_risk: 10 } };
        options.changeRisk?.(risk, sizes);
        return risk;
      }
      default: throw new Error(`Forbidden call ${name}`);
    }
  } };
  const desk = createPaperAutoDesk({
    symbols: ['BTCUSDc'], mt5, now: () => now, analyzeOnStart: true,
    emit(e) { if (e.type === 'signal') signals.push(e.signal); },
    budget: new AiBudgetGuard({ maxRunsPerDay: 10, maxTokensPerDay: 10000 }),
    async analyze(prompt, signal, progress, tools) {
      const p = { ...ready('BTCUSDc', 'BUY', 48479, 48164.25), take_profit: [48640.54], order_type: 'MARKET' };
      await tools.callTool('mt5_calculate_position_size', sizeArgs(p), signal, riskRun, p.proposal_id);
      return { ...reportsFor(p), answer: `FINAL_DECISION: ${JSON.stringify(p)}`,
        agents: FOREX_AGENT_NAMES, status: 'completed', usage: { inputTokens: 10, outputTokens: 1 } };
    },
  }, ctrl, 'VNC', e => audit.push(e));
  return { audit, signals, sizes: () => sizes,
    async run() { desk.setPaperAuto(true); await desk.pollOnce(); await desk.idle(); return desk.position(); } };
}

test('BTC 04:25 plan: recheck maximum rises, approved 0.11 lot is retained', async t => {
  const f = fixture(t, { changeRisk(r, n) { if (n >= 3) r.volume = r.sizing.volume = 0.12; } });
  const pos = await f.run();
  assert.equal(f.audit[0].status, 'PAPER_OPEN');
  assert.equal(pos.volume, 0.11);
  assert.equal(f.sizes(), 4);
});

test('recheck receipts and snapshot a few ms ahead of Desk clock verify', async t => {
  const f = fixture(t, { snapshotLeadMs: 5, changeRisk(r, n) {
    if (n >= 3) { r.tick.time_utc = iso(now + 5); r.as_of_utc = iso(now + 5); }
  } });
  assert.equal((await f.run()).volume, 0.11);
  assert.equal(f.audit[0].status, 'PAPER_OPEN');
});

test('recheck clock lead beyond skew retries one fresh sizing read', async t => {
  const f = fixture(t, { changeRisk(r, n) {
    if (n === 3) { r.tick.time_utc = iso(now + 500); r.as_of_utc = iso(now + 500); }
  } });
  assert.equal((await f.run()).volume, 0.11);
  assert.equal(f.sizes(), 5);
});

test('float representation in risk proof does not block recheck', async t => {
  const f = fixture(t, { changeRisk(r, n) {
    if (n >= 3) { r.existing_known_risk = 1e-9; r.sizing.combined_risk = 10 + 1e-9; }
  } });
  assert.equal((await f.run()).volume, 0.11);
});

for (const [name, mutate, code] of [
  ['maximum falls below approved lot', r => { r.volume = r.sizing.volume = 0.10; }, 'original_volume_above_max'],
  ['risk above cap', r => { r.sizing.estimated_risk = r.sizing.combined_risk = 10.1; }, 'original_risk_budget'],
  ['future tick beyond retry', r => { r.tick.time_utc = iso(now + 5000); r.as_of_utc = iso(now + 5000); }, 'original_future_tick'],
  ['stale tick', r => { r.tick.time_utc = iso(now - 31000); r.as_of_utc = iso(now); }, 'original_stale_tick'],
]) test(`recheck still blocks ${name} with a specific reason`, async t => {
  const f = fixture(t, { changeRisk(r, n) { if (n === 3) mutate(r); } });
  assert.equal(await f.run(), undefined);
  assert.equal(f.audit[0].status, 'RISK_REJECTED');
  assert.ok(f.signals[0].entryCheck.reasons.some(r => r.endsWith(`(${code})`)),
    JSON.stringify(f.signals[0].entryCheck));
});
