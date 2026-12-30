import assert from "node:assert/strict";
import { test } from "node:test";
import { approvedSizing, sizingClockLeadMs, sizingObservation, sizingProblem } from "../dist/forex/market-context.js";

const now = Date.UTC(2026, 11, 30, 21, 5, 47);
// Approved Risk Engine receipt as the bridge returns it: every check passed,
// reasons empty, tick/as_of stamped with the bridge clock.
function receipt(symbol, entry, stop, tickAt, stampAt = tickAt) {
  return {
    symbol, side: "sell", entry_price: entry, stop_loss_price: stop,
    decision: "RISK_APPROVED", approved: true, volume: 0.1,
    tick: { fresh: true, time_utc: new Date(tickAt).toISOString(), age_seconds: 0 },
    as_of_utc: new Date(stampAt).toISOString(),
    checks: [{ check: "sizing", passed: true, detail: "ok" }],
    reasons: [],
  };
}
const eur = { symbol: "EURUSDc", side: "sell", entry_price: 1.05977, stop_loss_price: 1.06026 };
const xau = { symbol: "XAUUSDc", side: "sell", entry_price: 3516.751, stop_loss_price: 3529.795 };

test("EUR 04:05 plan: bridge stamp a few ms ahead still verifies", () => {
  const r = receipt("EURUSDc", eur.entry_price, eur.stop_loss_price, now + 5);
  assert.equal(sizingProblem(r, eur, now), undefined);
  assert.equal(approvedSizing(r, eur, now), true);
});

test("XAU 00:03 plan: tick slightly after snapshot stamp verifies within skew", () => {
  const r = receipt("XAUUSDc", xau.entry_price, xau.stop_loss_price, now + 4, now);
  assert.equal(approvedSizing(r, xau, now), true);
});

test("lead beyond skew is a named problem with a bounded retry lead", () => {
  const r = receipt("EURUSDc", eur.entry_price, eur.stop_loss_price, now + 500);
  assert.equal(sizingProblem(r, eur, now), "FUTURE_TICK");
  assert.equal(sizingClockLeadMs(r, eur, now), 500);
  const obs = sizingObservation(r, false, sizingProblem(r, eur, now));
  assert.equal(obs.status, "UNVERIFIED");
  assert.match(obs.reasons[0], /FUTURE_TICK/);
});

test("large future lead and stale tick still fail closed without retry", () => {
  const future = receipt("EURUSDc", eur.entry_price, eur.stop_loss_price, now + 5000);
  assert.equal(sizingProblem(future, eur, now), "FUTURE_TICK");
  assert.equal(sizingClockLeadMs(future, eur, now), 0);
  const stale = receipt("EURUSDc", eur.entry_price, eur.stop_loss_price, now - 31_000);
  assert.equal(sizingProblem(stale, eur, now), "STALE_TICK");
  assert.equal(approvedSizing(stale, eur, now), false);
});

test("valid rejection keeps its concrete reason, never empty", () => {
  const rejected = {
    decision: "HOLD", approved: false, volume: null,
    checks: [{ check: "sizing", passed: false, detail: "Broker minimum volume exceeds the available risk budget." }],
    reasons: ["Broker minimum volume exceeds the available risk budget."],
  };
  const obs = sizingObservation(rejected, false);
  assert.equal(obs.status, "REJECTED");
  assert.match(obs.reasons[0], /Khối lượng tối thiểu vượt ngân sách rủi ro \(sizing\)/);
  const occupied = {
    decision: "HOLD", approved: false, volume: null,
    checks: [{ check: "portfolio_exposure", passed: false, detail: "occupied or invalid roster" }],
    reasons: ["occupied or invalid roster"],
  };
  assert.match(sizingObservation(occupied, false).reasons[0], /portfolio_exposure/);
});

test("unverifiable receipt without failed checks still explains itself", () => {
  const obs = sizingObservation({ decision: "RISK_APPROVED", approved: true, checks: [], reasons: [] }, false, "INVALID_SIZING");
  assert.equal(obs.status, "UNVERIFIED");
  assert.match(obs.reasons[0], /INVALID_SIZING/);
  assert.ok(sizingObservation(null, false).reasons.length > 0);
});
