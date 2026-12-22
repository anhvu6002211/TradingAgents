// Synthetic engine events only. No provider, bridge, broker or account state.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeskReview } from '../dist/forex/desk-review.js';
import { FOREX_AGENT_NAMES } from '../dist/forex/catalog.js';

const start = i => ({run: `run-${i}`, event: {type: 'agent.started', agent: FOREX_AGENT_NAMES[i]}});
const finish = (i, report = `report-${i}`) => ({run: `run-${i}`, event: {type: 'agent.completed', report}});
const analysts = [start(0), start(1), start(2), start(3), finish(2), finish(1), finish(3), finish(0)];
const debate = [start(4), start(5), finish(5), finish(4)];
const research = [...analysts, ...debate];
const final = [start(6), finish(6), start(7), finish(7)];
const turn = [...research, ...final];
function summarize(events) {
  const review = new DeskReview();
  for (const envelope of events) review.observe(envelope);
  return review.summary();
}
function invalid(events) {
  const result = summarize(events);
  assert.equal(result.valid, false);
  assert.equal(result.challenger, undefined);
  assert.equal(result.traderReport, undefined);
}

test('parallel analysts and researchers may finish in either order; proof belongs to this challenger run', () => {
  assert.deepEqual(summarize(turn), {
    valid: true, agents: FOREX_AGENT_NAMES, traderReport: 'report-6',
    challenger: {run: 'run-7', report: 'report-7'},
  });
});

test('observation records only explicit unique opinions and never copies research prose', () => {
  const events=turn.map(e=>e.event.type!=='agent.completed'?e:e.run==='run-2'?finish(2,'private prose\nBias: bearish'):
    e.run==='run-1'?finish(1,'view: BUY\nview: SELL'):e);
  assert.deepEqual(summarize(events).opinions,{[FOREX_AGENT_NAMES[2]]:'BEARISH'});
  assert.equal(summarize(events.slice(0,-1)).opinions,undefined);
});

test('all eight completions cannot repair a premature start at any stage boundary', () => {
  invalid([...analysts.slice(0, -1), start(4), finish(0), ...debate.slice(1), ...final]);
  invalid([...research.slice(0, -1), start(6), finish(4), ...final.slice(1)]);
  invalid([...research, start(6), start(7), finish(6), finish(7)]);
});

test('missing, blank, capped or failed reports cannot be replaced by a late completion', () => {
  invalid(turn.slice(0, -1));
  for (const event of [finish(0, '  ').event, {type: 'agent.capped'}, {type: 'agent.failed'}]) {
    invalid([start(0), {run: 'run-0', event}, ...turn.slice(1)]);
  }
});

test('duplicate roles, reused run IDs, unknown runs and second verdicts invalidate evidence', () => {
  invalid([...turn, {...start(7), run: 'other'}, {...finish(7), run: 'other'}]);
  invalid([...turn, {...start(6), run: 'run-0'}]);
  invalid([...turn, finish(99)]);
  invalid([...turn.slice(0, -1), finish(7, 'REJECTED'), finish(7, 'APPROVED')]);
  invalid([...turn, {run: 'extra', event: {type: 'agent.started', agent: 'unexpected'}}]);
});
