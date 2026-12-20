// Offline unit tests for the forex desk simulator.
// Compile first: node_modules/.bin/tsc -p tsconfig.build.json --outDir .forex-desk/simulator-offline --noEmitOnError
// Run: node --test tools/forex-simulator.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSimulator} from '../.forex-desk/simulator-offline/forex/simulator.js';

const SPREAD = 20;
const SL_OFFSET = 430;
const TP_OFFSET = 900;
const LOTS = 0.2;
const MAX_RISK = 10000 * 0.01; // 1% of 10k = 100

function fresh() {
  return createSimulator();
}

function approx(actual, expected, eps = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < eps,
    `expected ${actual} to be within ${eps} of ${expected}`,
  );
}

test('initial state is 90000/90020 with no pending order, no position, zero realized', () => {
  const sim = fresh();
  const s = sim.state();
  assert.equal(s.bid, 90000);
  assert.equal(s.ask, 90020);
  assert.equal(s.pending, null);
  assert.equal(s.position, null);
  assert.equal(s.realized, 0);
});

test('move() updates bid and keeps spread at 20', () => {
  const sim = fresh();
  sim.move(90250);
  const s = sim.state();
  assert.equal(s.bid, 90250);
  assert.equal(s.ask, 90250 + SPREAD);
});

test('reset() restores the initial state', () => {
  const sim = fresh();
  sim.move(90100);
  sim.place('BUY', 'LIMIT', 89920, 89490, 90820, LOTS);
  assert.ok(sim.state().pending);
  sim.reset();
  const s = sim.state();
  assert.equal(s.bid, 90000);
  assert.equal(s.ask, 90020);
  assert.equal(s.pending, null);
  assert.equal(s.position, null);
  assert.equal(s.realized, 0);
});

test('BUY LIMIT 89920 stays pending until ask reaches 89920, then fills at the limit', () => {
  const sim = fresh();
  sim.place('BUY', 'LIMIT', 89920, 89920 - SL_OFFSET, 89920 + TP_OFFSET, LOTS);

  let s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.pending);
  assert.equal(s.pending.entry, 89920);

  sim.move(89901); // ask = 89921, still above the limit
  s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.pending);

  sim.move(89900); // ask = 89920 -> ask trigger
  s = sim.state();
  assert.equal(s.pending, null);
  assert.ok(s.position);
  assert.equal(s.position.entry, 89920);
  assert.equal(s.position.sl, 89920 - SL_OFFSET);
  assert.equal(s.position.tp, 89920 + TP_OFFSET);
  approx(s.position.lots, LOTS);
});

test('SELL LIMIT 90100 stays pending until bid reaches 90100, then fills at the limit', () => {
  const sim = fresh();
  sim.place('SELL', 'LIMIT', 90100, 90100 + SL_OFFSET, 90100 - TP_OFFSET, LOTS);

  let s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.pending);
  assert.equal(s.pending.entry, 90100);

  sim.move(90099); // bid 90099 < 90100, not yet
  s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.pending);

  sim.move(90100); // bid trigger
  s = sim.state();
  assert.equal(s.pending, null);
  assert.ok(s.position);
  assert.equal(s.position.entry, 90100);
  assert.equal(s.position.sl, 90100 + SL_OFFSET);
  assert.equal(s.position.tp, 90100 - TP_OFFSET);
  approx(s.position.lots, LOTS);
});

test('cancel() removes a pending limit order and allows placing again', () => {
  const sim = fresh();
  sim.place('BUY', 'LIMIT', 89920, 89490, 90820, LOTS);
  assert.ok(sim.state().pending);
  sim.cancel();
  assert.equal(sim.state().pending, null);

  sim.place('BUY', 'LIMIT', 89920, 89490, 90820, LOTS);
  assert.ok(sim.state().pending);
});

test('duplicate place() is refused while an order is pending or a position is open', () => {
  const sim = fresh();
  sim.place('BUY', 'LIMIT', 89920, 89490, 90820, LOTS);
  assert.throws(() => sim.place('BUY', 'LIMIT', 89950, 89520, 90850, LOTS));

  const sim2 = fresh();
  sim2.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  assert.ok(sim2.state().position);
  assert.throws(() => sim2.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS));
});

test('wrong-side limit orders throw', () => {
  const sim = fresh();
  // BUY LIMIT above current ask (90020)
  assert.throws(() => sim.place('BUY', 'LIMIT', 90050, 89620, 90950, LOTS));
  // SELL LIMIT below current bid (90000)
  assert.throws(() => sim.place('SELL', 'LIMIT', 89950, 90380, 89050, LOTS));
});

test('limit orders more than 250 away throw', () => {
  const sim = fresh();
  assert.throws(() => sim.place('BUY', 'LIMIT', 89700, 89270, 90600, LOTS)); // 300+ away
  assert.throws(() => sim.place('SELL', 'LIMIT', 90300, 90730, 89400, LOTS)); // 300 away
});

test('BUY MARKET fills at ask with SL 430 and TP 900 from entry', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 90020 - SL_OFFSET, 90020 + TP_OFFSET, LOTS);
  const p = sim.state().position;
  assert.ok(p);
  assert.equal(p.entry, 90020);
  assert.equal(p.sl, 89590);
  assert.equal(p.tp, 90920);
  approx(p.lots, LOTS);
});

test('SL/TP on the wrong side of entry throw', () => {
  const sim = fresh();
  // BUY: SL above entry
  assert.throws(() => sim.place('BUY', 'MARKET', 90020, 90030, 90920, LOTS));
  // BUY: TP below entry
  assert.throws(() => sim.place('BUY', 'MARKET', 90020, 89590, 90010, LOTS));
  // SELL: SL below entry
  assert.throws(() => sim.place('SELL', 'MARKET', 90000, 89990, 89100, LOTS));
  // SELL: TP above entry
  assert.throws(() => sim.place('SELL', 'MARKET', 90000, 90430, 90010, LOTS));
});

test('lot size .20 is accepted while risk above 1% of 10k (100) is refused', () => {
  // 0.20 lots * (430 SL distance + 10 fee) = 88 risk <= 100
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  approx(sim.state().position.lots, LOTS);
  assert.ok(LOTS * SL_OFFSET <= MAX_RISK);

  // 0.30 lots * (430 + 10) = 132 risk > 100
  const sim2 = fresh();
  assert.throws(() => sim2.place('BUY', 'MARKET', 90020, 89590, 90920, 0.3));

  // non-positive lots are invalid
  assert.throws(() => fresh().place('BUY', 'MARKET', 90020, 89590, 90920, 0));
  assert.throws(() => fresh().place('BUY', 'MARKET', 90020, 89590, 90920, -0.2));
});

test('HALF requires +1R and a cost-protected SL, works once and preserves the SL', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);

  sim.move(90200); // +180 < +430 (1R)
  assert.throws(() => sim.manage('HALF'));
  approx(sim.state().position.lots, LOTS);

  sim.move(90460); // +440 > +430 (1R)
  assert.throws(() => sim.manage('HALF'));
  sim.manage('SL', 90040);
  sim.move(90449);
  assert.throws(() => sim.manage('HALF'));
  sim.move(90450);
  sim.manage('HALF');
  const s = sim.state();
  assert.ok(s.position);
  approx(s.position.lots, LOTS / 2);
  assert.equal(s.position.sl, 90040);
  assert.ok(s.realized > 0);

  assert.throws(() => sim.manage('HALF')); // only once
});

test('TP extension throws until the SL is protected', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  sim.move(90460);

  assert.throws(() => sim.manage('TP', 91500)); // SL still 89590

  sim.manage('SL', 90020); // entry alone does not cover fees
  assert.throws(() => sim.manage('TP', 91500));
  assert.throws(() => sim.manage('HALF'));
  sim.manage('SL', 90030);
  sim.manage('TP', 91500);
  assert.equal(sim.state().position.tp, 91500);
});

test('SL hit closes a BUY position automatically with a loss', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  sim.move(89560); // below SL 89590
  const s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.realized < 0);
});

test('TP hit closes a BUY position automatically with a profit', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  sim.move(90940); // above TP 90920
  const s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.realized > 0);
});

test('SELL position exits automatically at SL and TP', () => {
  const sim = fresh();
  sim.place('SELL', 'MARKET', 90000, 90430, 89100, LOTS);
  sim.move(90440); // bid >= SL 90430
  let s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.realized < 0);

  const sim2 = fresh();
  sim2.place('SELL', 'MARKET', 90000, 90430, 89100, LOTS);
  sim2.move(89070); // bid <= TP 89100
  s = sim2.state();
  assert.equal(s.position, null);
  assert.ok(s.realized > 0);
});

test('CLOSE exits an open position at the current price', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  sim.move(90220);
  sim.manage('CLOSE');
  const s = sim.state();
  assert.equal(s.position, null);
  assert.ok(s.realized > 0);
});

test('invalid actions and arguments throw', () => {
  const sim = fresh();
  assert.throws(() => sim.place('HOLD', 'MARKET', 90020, 89590, 90920, LOTS));
  assert.throws(() => sim.place('BUY', 'STOP', 89920, 89490, 90820, LOTS));
  assert.throws(() => sim.cancel()); // nothing pending
  assert.throws(() => sim.manage('HALF')); // no open position
  assert.throws(() => sim.manage('SL', 90000)); // no open position
  assert.throws(() => sim.manage('BOGUS'));
});

test('BTC deviation inclusive at 250; MARKET uses actual ask/bid, not the requested price', () => {
  const sim = fresh();
  sim.place('BUY', 'LIMIT', 89770, 89340, 90670, LOTS);
  sim.cancel();
  sim.place('SELL', 'LIMIT', 90250, 90680, 89350, LOTS);
  sim.cancel();
  assert.throws(() => sim.place('BUY', 'MARKET', 89769.99, 89590, 90920, LOTS));
  assert.throws(() => sim.place('SELL', 'LIMIT', 90250.01, 90680, 89350, LOTS));
  sim.place('SELL', 'MARKET', 90250, 90430, 89100, LOTS);
  assert.equal(sim.state().position.entry, 90000);
  assert.equal(sim.state().floating, -6); // spread + round-trip fee
});

test('risk includes fees, and the next trade uses remaining equity after a loss', () => {
  const sim = fresh();
  assert.throws(() => sim.place('BUY', 'MARKET', 90020, 89529.99, 90920, LOTS));
  sim.place('BUY', 'MARKET', 90020, 89530, 90920, LOTS);
  sim.move(89000);
  const s = sim.state();
  assert.equal(s.realized, -100);
  assert.equal(s.equity, 9900);
  assert.equal(s.riskLimit, 99);
  assert.throws(() => sim.place('BUY', 'MARKET', 89020, 88530, 89920, LOTS));
  sim.reset();
  assert.deepEqual(sim.state(), fresh().state());
});

test('a move through LIMIT and SL records both fills in price order', () => {
  const sim = fresh();
  sim.place('BUY', 'LIMIT', 89920, 89490, 90820, LOTS);
  sim.move(89000);
  const s = sim.state();
  assert.equal(s.pending, null);
  assert.equal(s.position, null);
  assert.deepEqual(s.journal.map(e => [e.price, e.pnl]), [[89920, null], [89920, null], [89490, -88]]);
});

test('SELL uses Ask for +1R and exits, realizes each half net of costs exactly once', () => {
  const sim = fresh();
  sim.place('SELL', 'LIMIT', 90100, 90530, 89200, LOTS);
  sim.move(90140);
  sim.move(89651);
  sim.manage('SL', 90090);
  assert.throws(() => sim.manage('SL', 90091));
  assert.throws(() => sim.manage('SL', 89671));
  assert.throws(() => sim.manage('TP', 89300));
  sim.manage('TP', 88900);
  assert.throws(() => sim.manage('HALF'));
  sim.move(89650);
  sim.manage('HALF');
  assert.equal(sim.state().realized, 42);
  assert.equal(sim.state().floating, 42);
  assert.equal(sim.state().equity, 10084);
  assert.throws(() => sim.manage('HALF'));
  sim.move(88881); // Ask = 88901
  assert.equal(sim.state().position.lots, 0.1);
  sim.move(88880);
  const s = sim.state();
  assert.equal(s.position, null);
  assert.equal(s.realized, 161);
  assert.deepEqual(s.journal.filter(e => e.pnl !== null).map(e => [e.lots, e.pnl, e.total]), [[0.1, 42, 42], [0.1, 119, 161]]);
});

test('odd or off-step volumes cannot produce an invalid partial close', () => {
  const sim = fresh();
  for (const lots of [0.001, 0.015, NaN, Infinity, '0.2']) {
    assert.throws(() => sim.place('BUY', 'MARKET', 90020, 89590, 90920, lots));
  }
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, 0.21);
  sim.move(90450);
  sim.manage('SL', 90030);
  assert.throws(() => sim.manage('HALF'));
  sim.manage('CLOSE');
  assert.equal(sim.state().realized, 88.2);
});

test('invalid changes and modifications to snapshots do not change simulator state', () => {
  const sim = fresh();
  sim.place('BUY', 'MARKET', 90020, 89590, 90920, LOTS);
  const before = sim.state();
  for (const level of [0, NaN, Infinity, 123.456, '90100']) {
    assert.throws(() => sim.move(level));
    assert.throws(() => sim.manage('SL', level));
  }
  assert.throws(() => sim.manage('BOGUS', 90000));
  assert.throws(() => sim.manage('CLOSE', 90300));
  sim.state().position.sl = 99999;
  sim.state().journal[0].price = 0;
  assert.deepEqual(sim.state(), before);
});

test('standalone page embeds the same engine and forbids network connections', async () => {
  const {simulatorPage} = await import('../.forex-desk/simulator-offline/forex/simulator-page.js');
  assert.match(simulatorPage, /connect-src 'none'/);
  assert.doesNotMatch(simulatorPage, /fetch\(|XMLHttpRequest|WebSocket|\/api\/|<script src=/i);
  assert.ok(simulatorPage.includes(createSimulator.toString()));
  const script = simulatorPage.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
});
