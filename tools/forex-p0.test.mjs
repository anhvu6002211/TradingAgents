// No model, server, MT5 client, controller or live state. Exercise the real tool adapter and runner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiBudgetGuard } from "../dist/forex/ai-budget.js";
import { FOREX_AGENT_NAMES } from "../dist/forex/catalog.js";
import { ForexDeskRunner } from "../dist/forex/desk-runner.js";
import { createMt5Tools } from "../dist/forex/mt5-tools.js";
import { OrderQueue } from "../dist/forex/order-queue.js";
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from "./forex-context-fixture.mjs";

const now = Date.UTC(2026, 0, 5, 12, 1);
const utc = (delta) => new Date(now + delta).toISOString();
const symbol = "SIM";
const buy = ready(symbol);
const sell = ready(symbol, "SELL", 10, 11);
const trigger = { kind: "M15_CLOSE_ABOVE", level: 10, close_utc: utc(-60_000) };
const size = "mt5_calculate_position_size";

async function run(p, options = {}) {
  const calls = [];
  let phase = "preflight";
  const runner = new ForexDeskRunner({
    now: () => now, symbols: [symbol], requiredAgents: FOREX_AGENT_NAMES, analyzeOnStart: true,
    emit() {}, budget: new AiBudgetGuard({ maxRunsPerDay: 1, maxTokensPerDay: 100 }),
    mt5: {
      async callTool(name, args) {
        if (name === "mt5_poll_state") return { symbols: { [symbol]: {
          ok: true, h1_valid: true, h1_stale: false, last_closed_h1_open_utc: utc(-3660000),
          tick_fresh: true, tick_time_utc: utc(options.pollDelta ?? 0), problems: [],
          fee_check: { status: "OK", unit_confirmed: true },
        } } };
        if (name === "mt5_get_tick") return { symbol, fresh: true, time_utc: utc(1), as_of_utc: utc(0) };
        if (name === "mt5_get_market_context") return contextFixture(symbol, now);
        if (name === "mt5_get_market_snapshot") {
          const s = snapshotFixture(symbol, now);
          Object.assign(s.timeframes.M15, {
            columns: ["time_utc", "open", "high", "low", "close", "tick_volume", "spread_points"],
            rows: [[options.open ?? utc(-960000), 10, 12, 8, options.close ?? 11, 100, 1]],
          });
          return s;
        }
        assert.equal(name, size);
        assert.equal(Object.hasOwn(args, "proposal_id"), false);
        calls.push({ phase, ...args });
        const result = sized(args, now);
        return options[phase]?.(result) ?? result;
      },
    },
    async analyze(_prompt, signal, _progress, tools) {
      if (options.badTick) await tools.callTool("mt5_get_tick", { symbol }, signal);
      if (!options.skip) {
        const tool = createMt5Tools(tools).find(t => t.name === size);
        const input = tool.input.parse({ ...sizeArgs(p), proposal_id: p.proposal_id, ...options.args });
        await tool.run(input, { signal, evidence: { run: options.run ?? riskRun } });
      }
      phase = "final";
      return { agents: FOREX_AGENT_NAMES, status: "completed", usage: { inputTokens: 1, outputTokens: 1 },
        ...reportsFor(p), ...options.reports, answer: options.answer ?? `FINAL_DECISION: ${JSON.stringify(p)}` };
    },
  });
  await runner.pollOnce();
  await runner.idle();
  return { signal: runner.recentSignals()[0]?.signal, calls, state: runner.analysisStatus()[0] };
}

function blocked({ signal, calls }) {
  assert.equal(signal?.final, "HOLD");
  assert.equal(signal.volume, null);
  assert.ok(!calls.some(c => c.phase === "final"));
}

test("WATCHLIST and CONDITIONAL never become executable, even at the entry price", async () => {
  for (const status of ["WATCHLIST", "CONDITIONAL"]) {
    const p = { ...buy, status, trigger };
    const result = await run(p);
    blocked(result);
    assert.equal(result.signal.displayStatus, status);
    blocked(await run(buy, { reports: reportsFor(p) }));
  }
  const queue = new OrderQueue({}, () => false, {}, () => false, () => now);
  for (const status of [undefined, "WATCHLIST", "CONDITIONAL"]) {
    assert.equal(await queue.offer({ ...buy, status, at: utc(0), final: "BUY", volume: 0.1 }), null);
  }
});

test("BUY and SELL require two independent calls with unchanged prices, including confirmed M15", async () => {
  for (const p of [buy, sell, { ...buy, trigger }, { ...sell, trigger: { ...trigger, kind: "M15_CLOSE_BELOW" } }]) {
    const { signal, calls } = await run(p, { close: p.decision === "BUY" ? 11 : 9 });
    assert.equal(signal.final, p.decision);
    assert.equal(signal.volume, 0.1);
    assert.deepEqual(calls, ["preflight", "final"].map(phase => ({ phase, ...sizeArgs(p) })));
  }
});

test("even unanimous approval cannot place stops or targets on the wrong side of entry", async () => {
  for (const [plan, wrong, valid] of [[buy, 9, 12], [sell, 11, 8]]) {
    for (const patch of [{stop_loss: plan.entry}, {stop_loss: valid}, {take_profit: [plan.entry]},
      {take_profit: [valid, wrong]}]) {
      const result = await run({...plan, ...patch});
      blocked(result);
      assert.equal(result.signal.displayStatus, "BLOCKED");
      assert.match(result.signal.reasons.join(), /dừng lỗ hoặc chốt lời/);
    }
  }
});

test("unverified, forming, older and equality-only M15 triggers fail closed", async () => {
  for (const opts of [{close: 10}, {close: 9}, {open: utc(-60000)}, {open: utc(-1860000)}]) {
    blocked(await run({ ...buy, trigger }, opts));
  }
  blocked(await run({ ...buy, trigger: { ...trigger, close_utc: utc(-960000) } }));
});

test("wrong actor, proposal, run, trade fields, rejected or missing evidence cannot size a final order", async () => {
  for (const opts of [
    { skip: true }, { run: "turn.main" }, { run: "turn.fx-risk-challenger.7" },
    { reports: { challenger: undefined } }, { reports: { traderReport: undefined } },
    { reports: { challenger: { run: riskRun, report: "RISK_APPROVAL: other" } } },
    { reports: reportsFor({ ...buy, entry: 10.1 }) }, { reports: reportsFor({ ...buy, trigger }) },
    ...[{proposal_id:"p2"}, {symbol:"OTHER"}, {side:"sell"}, {entry_price:10.1}, {stop_loss_price:9.1}].map(args => ({args})),
    { preflight: r => ({...r, symbol:"OTHER"}) }, { preflight: r => ({...r, checks:[{passed:false}]}) },
    { preflight: () => ({decision:"HOLD", approved:false}) },
  ]) blocked(await run(buy, opts));
});

test("strict schema rejects missing status, unsupported trigger and non-string decision", async () => {
  for (const patch of [{status: undefined}, {trigger:null}, {trigger:{kind:"RETEST"}}, {decision:["BUY"]}, {entry:"10"}]) {
    blocked(await run(buy, { answer:`FINAL_DECISION: ${JSON.stringify({...buy,...patch})}` }));
  }
});

test("future or expired poll, preflight and final sizing timestamps cannot authorize a signal", async () => {
  const invalidSession = await run(buy, { badTick: true });
  blocked(invalidSession);
  assert.equal(invalidSession.signal.displayStatus, "DATA_HOLD");
  assert.equal(invalidSession.calls.length, 0);
  for (const ms of [1, -30001]) {
    const poll = await run(buy, { pollDelta: ms });
    assert.ok(poll.state.dataIssue);
    assert.equal(poll.calls.length, 0);
    const change = r => ({...r, tick:{...r.tick,time_utc:utc(ms)}});
    blocked(await run(buy, {preflight: change}));
    const {signal} = await run(buy, {final: change});
    assert.equal(signal.final, "HOLD");
    assert.equal(signal.volume, null);
  }
  const atLimit = r => ({...r, tick:{...r.tick,age_seconds:30,time_utc:utc(-30000)}});
  assert.equal((await run(buy, {preflight:atLimit, final:atLimit})).signal.final, "BUY");
});
