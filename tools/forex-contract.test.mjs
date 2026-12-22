// Offline only. No engine.ask(), order queue, provider, broker or persisted state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFinalDecision } from "../dist/forex/desk-runner.js";
import { challengerApproves, matchesTrader, readDecision, triggerConfirmed } from "../dist/forex/entry-contract.js";
import { contextSession } from "../dist/forex/market-context.js";
import { createMt5Tools } from "../dist/forex/mt5-tools.js";
import { ToolRegistry } from "../dist/tools/registry.js";
import { contextFixture, snapshotFixture, ready, reportsFor, sizeArgs } from "./forex-context-fixture.mjs";

const symbol = "SIM";
const buy = ready(symbol);
const json = JSON.stringify(buy);
const final = (payload) => parseFinalDecision(`FINAL_DECISION: ${payload}`, symbol);
const approval = reportsFor(buy).challenger.report;
const size = "mt5_calculate_position_size";
const start = Date.UTC(2026, 0, 5, 12, 1);

test("C01: duplicate and escaped JSON names fail in Main, Trader and nested triggers", () => {
  const valid = final(json);
  assert.ok(valid);
  for (const payload of [
    json.replace('{', '{"status":"CONDITIONAL",'),
    json.replace('{', String.raw`{"statu\u0073":"CONDITIONAL",`),
    json.replace('"kind":', '"kind":"M15_CLOSE_ABOVE","kind":'),
    json.replace('"kind":', String.raw`"k\u0069nd":"IMMEDIATE","kind":`),
  ]) {
    assert.equal(final(payload), null);
    assert.equal(matchesTrader(valid, `TRADER_PROPOSAL: ${payload}`), false);
  }
  const wait = { ...buy, status: "CONDITIONAL", conditions: ['retest {"status": "x"}'] };
  assert.deepEqual(final(JSON.stringify(wait)), wait);
});

test("C02/C05: one complete verdict only, regardless of spacing", () => {
  for (const text of [approval, approval.replace(": ", ":"), "RISK_APPROVAL: p1", "RISK_APPROVAL:p1", " RISK_APPROVAL\t:  p1\r\n"])
    assert.equal(challengerApproves(text, "p1"), true, text);
  for (const text of [
    "REJECT: HOLD\nRISK_APPROVAL: p1", `REJECT\n${approval}`, `${approval}\nHOLD`,
    approval.replace("APPROVED", "REJECTED"), approval.replace("p1", "other"),
    approval.replace("{", '{"verdict":"REJECTED",'), approval.replace("{", '{"conditions":["wait"],'),
    `${approval}\n${approval}`, `${approval}\nRISK_APPROVAL:p1`, "RISK_APPROVAL:\np1", "RISK_VERDICT: {bad}",
  ]) assert.equal(challengerApproves(text, "p1"), false, text);
});

test("C03: READY is standalone; no hidden pending condition or prose override", () => {
  for (const prefix of ["Do not enter before a future retest.", "Chờ xác nhận.", "Analysis", "HOLD"]) {
    assert.equal(parseFinalDecision(`${prefix}\r\nFINAL_DECISION: ${json}`, symbol), null);
    assert.equal(parseFinalDecision(`${prefix}\n**FINAL_DECISION: ${json}**`, symbol), null);
  }
  assert.equal(final(JSON.stringify({ ...buy, conditions: ["retest"] })), null);
  assert.equal(final(JSON.stringify({ ...buy, conditions: [] })).status, "READY_TO_EXECUTE");
  assert.equal(parseFinalDecision(`Wait\nFINAL_DECISION: {"symbol":"SIM","decision":"HOLD"}`, symbol).decision, "HOLD");
});

test("C04: the model sees required proposal_id; invalid IDs never reach MCP", async () => {
  const calls = [];
  const registry = new ToolRegistry(createMt5Tools({ async callTool(...args) { calls.push(args); return {}; } }));
  assert.ok(registry.specs([size])[0].inputSchema.required.includes("proposal_id"));
  for (const proposal_id of [undefined, "", "bad id", "x".repeat(65)]) {
    const args = { ...sizeArgs(buy), ...(proposal_id === undefined ? {} : { proposal_id }) };
    const result = await registry.execute({ callId: "size", name: size, args }, new Set([size]), { signal: new AbortController().signal });
    assert.equal(result.failure, "invalid_arguments");
  }
  assert.equal(calls.length, 0);
});

for (const tf of ["H4", "H1"]) {
  test(`${tf}: drift in a snapshot or candle read latches DATA_HOLD before sizing`, async () => {
    for (const tool of ["mt5_get_market_snapshot", "mt5_get_closed_candles"]) {
      let calls = 0;
      const s = snapshotFixture(symbol, start);
      const session = contextSession({ async callTool(name) {
        if (name === "mt5_get_market_context") return contextFixture(symbol, start);
        if (name === size) calls++;
        return name === "mt5_get_market_snapshot" ? s : { symbol, timeframe: tf, ...s.timeframes[tf] };
      } }, symbol, () => start);
      await session.load();
      await session.tools.callTool(tool, { symbol, timeframe: tf });
      assert.equal(session.issue(), undefined);
      s.timeframes[tf].quality.last_closed_close_utc = new Date(start - 61_000).toISOString();
      assert.equal((await session.tools.callTool(tool, { symbol, timeframe: tf })).analysis_allowed, false);
      assert.equal(session.issue(), "DATA_HOLD");
      assert.equal(await session.load(), null);
      assert.equal((await session.tools.callTool(size, sizeArgs(buy))).approved, false);
      assert.equal(calls, 0);
    }
  });
  test(`${tf}: a refresh cannot replace the original setup timestamps`, async () => {
    let now = start;
    const session = contextSession({ async callTool() {
      const c = contextFixture(symbol, now);
      if (now !== start) c.regime[tf].as_of_utc = new Date(start - 61_000).toISOString();
      return c;
    } }, symbol, () => now);
    assert.ok(await session.load());
    now += 31_000;
    assert.equal(await session.load(), null);
    assert.equal(session.issue(), "DATA_HOLD");
  });
}

test("M15 may advance on refresh with unchanged H4/H1", async () => {
  let now = start;
  const session = contextSession({ async callTool() { return contextFixture(symbol, now); } }, symbol, () => now);
  const first = await session.load();
  now += 900_000;
  const next = await session.load();
  assert.notEqual(first.regime.M15.as_of_utc, next.regime.M15.as_of_utc);
  assert.equal(session.issue(), undefined);
});

test("C06: readDecision accepts both markers only for the matching marker", () => {
  const payload = JSON.stringify(buy);
  const expected = readDecision(`FINAL_DECISION: ${payload}`, symbol, "FINAL_DECISION");
  assert.ok(expected);
  for (const marker of ["FINAL_DECISION", "TRADER_PROPOSAL"])
    assert.deepEqual(readDecision(`${marker}: ${payload}`, symbol, marker), expected);
  assert.equal(readDecision(`TRADER_PROPOSAL: ${payload}`, symbol, "FINAL_DECISION"), null);
  assert.equal(readDecision(`FINAL_DECISION: ${payload}`, symbol, "TRADER_PROPOSAL"), null);
  assert.equal(readDecision(`FINAL_DECISION: ${payload}`, "OTHER", "FINAL_DECISION"), null);
});

test("C07: BTCUSDc SELL LIMIT CONDITIONAL keeps six conditions and enforces length and count bounds", () => {
  const closeUtc = new Date(Date.UTC(2026, 1, 2, 12, 15)).toISOString();
  const base = {
    symbol: "BTCUSDc", decision: "SELL", proposal_id: "btc-sell-1", order_type: "LIMIT",
    entry: 96000, stop_loss: 97000, take_profit: [94000], status: "CONDITIONAL",
    trigger: { kind: "M15_CLOSE_BELOW", level: 95000, close_utc: closeUtc },
    conditions: ["c1", "c2", "c3", "c4", "c5", "x".repeat(240)],
  };
  const read = (proposal) => {
    const payload = JSON.stringify(proposal);
    const parsed = readDecision(`FINAL_DECISION: ${payload}`, base.symbol, "FINAL_DECISION");
    assert.deepEqual(readDecision(`TRADER_PROPOSAL: ${payload}`, base.symbol, "TRADER_PROPOSAL"), parsed);
    return parsed;
  };
  const parsed = read(base);
  assert.deepEqual(parsed, base);
  assert.equal(parsed.conditions.length, 6);
  assert.equal(parsed.conditions[5].length, 240);
  for (const length of [241, 315])
    assert.equal(read({ ...base, conditions: [...base.conditions.slice(0, 5), "y".repeat(length)] }), null);
  const eight = read({ ...base, conditions: Array.from({ length: 8 }, (_, i) => `condition ${i + 1}`) });
  assert.equal(eight.conditions.length, 8);
  assert.equal(read({ ...base, conditions: Array.from({ length: 9 }, (_, i) => `condition ${i + 1}`) }), null);
  assert.equal(read({ ...base, status: "READY_TO_EXECUTE" }), null);
});

test("C08: matchesTrader requires an exact proposal and triggerConfirmed never promotes CONDITIONAL", () => {
  const closeUtc = new Date(Date.UTC(2026, 1, 2, 12, 15)).toISOString();
  const openUtc = new Date(Date.UTC(2026, 1, 2, 12, 0)).toISOString();
  const base = {
    symbol: "BTCUSDc", decision: "SELL", proposal_id: "btc-sell-1", order_type: "LIMIT",
    entry: 96000, stop_loss: 97000, take_profit: [94000], status: "CONDITIONAL",
    trigger: { kind: "M15_CLOSE_BELOW", level: 95000, close_utc: closeUtc },
    conditions: ["c1", "c2", "c3", "c4", "c5", "x".repeat(240)],
  };
  const proposal = readDecision(`TRADER_PROPOSAL: ${JSON.stringify(base)}`, "BTCUSDc", "TRADER_PROPOSAL");
  assert.deepEqual(proposal, base);
  assert.equal(matchesTrader(proposal, `TRADER_PROPOSAL: ${JSON.stringify(base)}`), true);
  assert.equal(matchesTrader(proposal, `TRADER_PROPOSAL: ${JSON.stringify({ ...base, entry: 96001 })}`), false);
  assert.equal(matchesTrader(proposal, `TRADER_PROPOSAL: ${JSON.stringify({ ...base, order_type: "MARKET" })}`), false);
  assert.equal(matchesTrader(proposal, `TRADER_PROPOSAL: ${JSON.stringify({ ...base, conditions: [...base.conditions.slice(0, 5), "x".repeat(239)] })}`), false);
  assert.equal(matchesTrader(proposal, `TRADER_PROPOSAL: ${JSON.stringify({ ...base, conditions: [...base.conditions.slice(0, 5), "x".repeat(241)] })}`), false);
  assert.equal(matchesTrader(proposal, undefined), false);
  const snapshot = {
    timeframes: { M15: {
      columns: ["time_utc", "open", "high", "low", "close"],
      rows: [[openUtc, 95050, 95100, 94850, 94900]],
      quality: { last_closed_close_utc: closeUtc },
    } },
  };
  assert.equal(triggerConfirmed(proposal, snapshot), false);
  const ready = { ...base, status: "READY_TO_EXECUTE", conditions: [] };
  assert.equal(triggerConfirmed(ready, snapshot), true);
  assert.equal(triggerConfirmed({ ...ready, trigger: { ...ready.trigger, level: 94800 } }, snapshot), false);
  assert.equal(triggerConfirmed({ ...ready, trigger: { kind: "IMMEDIATE" } }, snapshot), true);
  assert.equal(triggerConfirmed(ready, { timeframes: { M15: { ...snapshot.timeframes.M15, quality: { last_closed_close_utc: openUtc } } } }), false);
});
