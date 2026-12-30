import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFinalQuote } from "../dist/forex/market-context.js";
import { contextFixture, snapshotFixture } from "./forex-context-fixture.mjs";

const symbol = "XAUUSDc";
const start = Date.UTC(2026, 11, 30, 20, 0, 0);
// Analysis cycle runs ~2 minutes; the final quote is read fresh at decision time.
const initial = contextFixture(symbol, start);
const decided = start + 120_000;

function quoteAt(tickAt, asOf = tickAt) {
  const snap = snapshotFixture(symbol, decided);
  snap.as_of_utc = new Date(asOf).toISOString();
  snap.tick.time_utc = new Date(tickAt).toISOString();
  return snap;
}

test("fresh final quote after a long cycle passes", () => {
  const checked = checkFinalQuote(quoteAt(decided - 500), initial, decided);
  assert.equal(checked.ok, true);
});

test("bridge stamp a few ms ahead of the machine clock passes within skew", () => {
  const checked = checkFinalQuote(quoteAt(decided + 5, decided + 5), initial, decided);
  assert.equal(checked.ok, true);
  assert.ok(checked.asOf <= decided);
});

test("tick slightly after the snapshot stamp passes within skew", () => {
  const checked = checkFinalQuote(quoteAt(decided + 40, decided), initial, decided);
  assert.equal(checked.ok, true);
});

test("future quote beyond skew still holds; small lead retries, large does not", () => {
  const small = checkFinalQuote(quoteAt(decided + 500, decided + 500), initial, decided);
  assert.equal(small.ok, false);
  assert.equal(small.retry, true);
  const large = checkFinalQuote(quoteAt(decided + 5_000, decided + 5_000), initial, decided);
  assert.equal(large.ok, false);
  assert.equal(large.retry, false);
});

test("stale tick still holds", () => {
  const checked = checkFinalQuote(quoteAt(decided - 31_000, decided), initial, decided);
  assert.equal(checked.ok, false);
});

test("quote older than the analysis start still holds", () => {
  const checked = checkFinalQuote(quoteAt(start - 1_000, start - 1_000), initial, decided);
  assert.equal(checked.ok, false);
});
