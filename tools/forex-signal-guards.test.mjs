// Offline regression tests. No runtime entry point, model, broker or account state is loaded.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AiBudgetGuard } from "../dist/forex/ai-budget.js";
import { AutoTradingController } from "../dist/forex/auto-controller.js";
import { ForexDeskRunner } from "../dist/forex/desk-runner.js";
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from "./forex-context-fixture.mjs";

const start = Date.UTC(2026, 0, 5, 12, 14, 59);
const snapshotTool = "mt5_get_market_snapshot";
const sizedCalls = ["mt5_poll_state", snapshotTool, "mt5_calculate_position_size"];

const agents = Array.from({ length: 8 }, (_, i) => `specialist-${i}`);
const plan = { ...ready("SIM"), take_profit: [12] };
const decision = `FINAL_DECISION: ${JSON.stringify(plan)}`;
const approval = { decision: "RISK_APPROVED", approved: true, volume: 0.1 };

async function simulate({
  answer = decision, risk = approval, during, reports = agents,
  contextAge = 0, analysisMs = 0, sizingMs = 0, snapshot = (s) => s,
  progressReports = false,
} = {}) {
  let now = start;
  const events = [];
  const calls = [];
  const statuses = [];
  let revision = 0;
  let analyses = 0;
  let reads = 0;
  let preflight = false;
  const runner = new ForexDeskRunner({
    symbols: ["SIM"],
    now: () => now,
    requiredAgents: agents,
    permissionVersion: () => revision,
    budget: new AiBudgetGuard({ maxRunsPerDay: 1, maxTokensPerDay: 100 }),
    emit(event) {
      events.push(event);
    },
    mt5: {
      async callTool(name, args) {
        if (preflight && name === "mt5_calculate_position_size") return sized(args, now);
        if (name === "mt5_get_market_context") return contextFixture("SIM", now - contextAge);
        calls.push(name);
        if (name === snapshotTool) {
          reads++;
          if (during === "retry" && reads === 2) revision++;
          return snapshot(snapshotFixture("SIM", now), reads);
        }
        if (name === "mt5_poll_state") {
          return {
            symbols: {
              SIM: {
                ok: true,
                fee_check: { status: "OK", unit_confirmed: true },
                h1_valid: true,
                h1_stale: false,
                tick_fresh: true, tick_time_utc: new Date(now).toISOString(),
                problems: [],
                last_closed_h1_open_utc: "2026-01-05T11:00:00Z",
              },
            },
          };
        }
        assert.equal(name, "mt5_calculate_position_size");
        if (during === "risk") revision += 2;
        now += sizingMs;
        const { decision, approved, volume, ...echo } = sized(args, now);
        return { ...echo, ...risk };
      },
    },
    async analyze(_prompt, signal, progress, tools) {
      if (progressReports) {
        const snapshotStatus = () => {
          const status = runner.analysisStatus()[0];
          return { completedAgents: [...status.completedAgents], completed: status.completed };
        };
        const initial = snapshotStatus();
        progress?.([agents[2], agents[2], "unknown", agents[0]]);
        statuses.push({ initial, updated: snapshotStatus() });
      }
      preflight = true;
      await tools.callTool("mt5_calculate_position_size", sizeArgs(plan), signal, riskRun, plan.proposal_id);
      preflight = false;
      analyses++;
      now += analysisMs;
      if (during === "analysis") revision++;
      if (during === "stop") runner.stop();
      if (during === "pause") runner.paused = true;
      return { ...reportsFor(plan), answer, agents: reports, status: "completed", usage: { inputTokens: 2, outputTokens: 1 } };
    },
  });
  await runner.pollOnce();
  assert.equal(runner.analyzeNow({ symbol: "SIM" }).started, true);
  // Pause/stop are simulated inside analyze(), after the async data preflight.
  await runner.idle();
  const signals = events.filter((event) => event.type === "signal");
  assert.equal(signals.length, 1);
  assert.equal(analyses, 1, "never rerun the agents to refresh the quote");
  assert.ok(calls.every((name) => sizedCalls.includes(name)));
  return { signal: signals[0].signal, calls, statuses };
}

test("a complete, unchanged simulated run retains its approved signal", async () => {
  const { signal, calls } = await simulate();
  assert.equal(signal.final, "BUY");
  assert.equal(signal.volume, 0.1);
  assert.deepEqual(calls, sizedCalls);
});

test("quality is advisory, uses the independent sizing proof and needs no additional reads", async () => {
  const { signal, calls } = await simulate({ risk: {
    ...approval, account_currency: "USC", config: { costs_per_lot: 180, costs_currency: "USC" },
    loss_per_lot: 125, buffer_points: 25, stop_distance_points: 100, stressed_stop_price: 8.75,
  } });
  assert.deepEqual(calls, sizedCalls);
  assert.equal(signal.quality.netR, -5 / 305);
  assert.equal(signal.quality.regimes.H4, "RANGING");
  assert.equal(signal.quality.breaks.H1, "UNAVAILABLE");
  assert.equal(signal.final, "BUY");
  assert.equal(signal.volume, 0.1);
  assert.deepEqual(signal.reasons, []);
});

test("M15 rollover and expired initial quote do not veto a fresh H4/H1 setup", async () => {
  // 12:14:59 -> 12:15:01; context expires after 1s, poll remains fresh.
  const { signal, calls } = await simulate({ contextAge: 28_000, analysisMs: 2_000 });
  assert.equal(signal.quality.regimes.M15, "UNAVAILABLE");
  assert.equal(signal.quality.asOf.M15, "2026-01-05T12:15:00.000Z");
  assert.equal(signal.quality.netR, null);
  assert.deepEqual(calls, sizedCalls);
  assert.equal(signal.final, "BUY");
  assert.equal(signal.volume, 0.1);
});

const expired = (s) => ({ ...s, tick: { ...s.tick, time_utc: new Date(start - 30_001).toISOString() } });
const readFailures = [() => { throw Error("offline"); }, () => null, expired];

test("one failed or expired read can recover without a second analysis or sizing", async () => {
  for (const fail of readFailures) {
    const { signal, calls } = await simulate({ snapshot: (s, n) => n === 1 ? fail(s) : s });
    assert.deepEqual(calls, ["mt5_poll_state", snapshotTool, snapshotTool, "mt5_calculate_position_size"]);
    assert.equal(signal.final, "BUY");
    assert.equal(signal.volume, 0.1);
  }
});

test("failed retry, changed H1 or revoked permission never reaches sizing", async () => {
  const changed = (s, n) => {
    if (n === 1) return null;
    s.timeframes.H1.quality.last_closed_close_utc = new Date(start - 1000).toISOString();
    return s;
  };
  for (const opts of [...readFailures.map(snapshot => ({ snapshot })), { snapshot: changed },
    { during: "retry", snapshot: (s, n) => n === 1 ? null : s }]) {
    const { signal, calls } = await simulate(opts);
    assert.deepEqual(calls, ["mt5_poll_state", snapshotTool, snapshotTool]);
    assert.equal(signal.displayStatus, opts.during ? "BLOCKED" : "DATA_HOLD");
    assert.equal(signal.final, "HOLD");
    assert.equal(signal.volume, null);
  }
});

test("a refreshed quote still requires risk approval", async () => {
  const { signal, calls } = await simulate({ snapshot: (s, n) => n === 1 ? expired(s) : s,
    risk: { decision: "HOLD", approved: false } });
  assert.deepEqual(calls, ["mt5_poll_state", snapshotTool, snapshotTool, "mt5_calculate_position_size"]);
  assert.equal(signal.displayStatus, "BLOCKED");
  assert.equal(signal.volume, null);
});

test("unconfirmed snapshots and changed H4/H1 bars stop before final sizing", async () => {
  for (const [label, snapshot] of Object.entries({
    denied: (s) => ({ ...s, analysis_allowed: false }),
    wrongSymbol: (s) => ({ ...s, symbol: "OTHER" }),
    invalidTime: (s) => ({ ...s, as_of_utc: "bad" }),
    missingFrame: (s) => { delete s.timeframes.H1; return s; },
    staleM15: (s) => { s.timeframes.M15.quality.stale = true; return s; },
    ...Object.fromEntries(["H4", "H1"].map((tf) => [tf, (s) => {
      s.timeframes[tf].quality.last_closed_close_utc = new Date(start - 1000).toISOString();
      return s;
    }])),
  })) {
    const { signal, calls } = await simulate({ snapshot });
    assert.deepEqual(calls, ["mt5_poll_state", snapshotTool], label);
    assert.equal(signal.displayStatus, "DATA_HOLD", label);
    assert.equal(signal.final, "HOLD", label);
    assert.equal(signal.volume, null, label);
  }
});

test("invalid timestamps and non-executable quotes cannot reach sizing", async () => {
  for (const patch of [
    { fresh: false }, { bid: undefined }, { ask: NaN }, { bid: 0 }, { ask: 9 },
    ...[undefined, "bad", "2026-01-05T12:14:59", new Date(start + 5000).toISOString()]
      .map((time_utc) => ({ time_utc })),
  ]) {
    const { signal, calls } = await simulate({ snapshot: (s) => ({ ...s, tick: { ...s.tick, ...patch } }) });
    assert.deepEqual(calls, ["mt5_poll_state", snapshotTool]);
    assert.equal(signal.displayStatus, "DATA_HOLD");
    assert.equal(signal.final, "HOLD");
    assert.equal(signal.volume, null);
  }
});

test("quote age is measured from the tick again after sizing, independently of poll age", async () => {
  for (const sizingMs of [1000, 1001]) {
    const { signal, calls } = await simulate({
      sizingMs,
      snapshot: (s) => ({ ...s, tick: { ...s.tick, time_utc: new Date(start - 29_000).toISOString() } }),
    });
    assert.deepEqual(calls, sizedCalls);
    assert.equal(signal.displayStatus, sizingMs === 1000 ? "BUY" : "DATA_HOLD");
    assert.equal(signal.final, sizingMs === 1000 ? "BUY" : "HOLD");
    assert.equal(signal.volume, sizingMs === 1000 ? 0.1 : null);
  }
});

test("a bold decision line preserves HOLD and sends BUY through final sizing", async () => {
  const hold = 'FINAL_DECISION: {"symbol":"SIM","decision":"HOLD","entry":null,"stop_loss":null,"take_profit":[]}';
  for (const [line, expected] of [[hold, "HOLD"], [decision, "BUY"]]) {
    const prefix = expected === "HOLD" ? "Analysis\r\n\r\n" : "";
    const { signal, calls } = await simulate({ answer: `${prefix}**${line}**\r\n` });
    assert.equal(signal.ai?.decision, expected);
    assert.equal(signal.final, expected);
    assert.equal(signal.volume, expected === "BUY" ? 0.1 : null);
    assert.deepEqual(calls, expected === "BUY" ? sizedCalls : ["mt5_poll_state"]);
  }
});

test("changing permissions, pausing or stopping during a run discards its approval", async () => {
  for (const during of ["analysis", "risk", "pause", "stop"]) {
    const { signal } = await simulate({ during });
    assert.equal(signal.final, "HOLD", during);
    assert.equal(signal.volume, null);
  }
});

test("inconsistent risk responses cannot create a sized signal", async () => {
  for (const risk of [
    { decision: "RISK_APPROVED", volume: 0.1 },
    { ...approval, approved: false },
    ...[0, -1, NaN, Infinity].map((volume) => ({ ...approval, volume })),
  ]) {
    const { signal } = await simulate({ risk });
    assert.equal(signal.final, "HOLD");
    assert.equal(signal.volume, null);
  }
});

test("ambiguous decisions, missing symbol and missing reports never reach sizing", async () => {
  for (const options of [
    { answer: `${decision}\n${decision}` },
    { answer: `${decision}\n**${decision}**` },
    { answer: `**${decision}**\nTrailing analysis` },
    { answer: decision.replace('"symbol":"SIM",', "") },
    { answer: decision.replace('"SIM"', '"OTHER"') },
    { reports: agents.slice(1) },
  ]) {
    const { signal, calls } = await simulate(options);
    assert.equal(signal.final, "HOLD");
    assert.deepEqual(calls, ["mt5_poll_state"]);
  }
});

test("duplicate, unknown or missing agent rosters are blocked; a reordered complete roster keeps BUY", async () => {
  for (const [label, reports] of [
    ["duplicate appended", [...agents, agents[0]]],
    ["unknown appended", [...agents, "specialist-8"]],
    ["missing replaced with duplicate", [...agents.slice(0, 7), agents[0]]],
  ]) {
    const { signal, calls } = await simulate({ reports });
    assert.equal(signal.displayStatus, "BLOCKED", label);
    assert.equal(signal.final, "HOLD", label);
    assert.equal(signal.volume, null, label);
    assert.deepEqual(calls, ["mt5_poll_state"], label);
  }
  const { signal, calls } = await simulate({ reports: [...agents].reverse() });
  assert.equal(signal.final, "BUY");
  assert.equal(signal.volume, 0.1);
  assert.deepEqual(calls, sizedCalls);
});

test("analysis progress reports known roster agents once each in roster order", async () => {
  const { statuses: [status] = [] } = await simulate({ progressReports: true });
  assert.ok(status, "analysis progress should have been reported");
  assert.deepEqual(status.initial.completedAgents, []);
  assert.deepEqual(status.updated.completedAgents, [agents[0], agents[2]]);
  assert.equal(status.updated.completed, 2);
});

test("a state persistence failure never leaves either switch armed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controller = new AutoTradingController(join(dir, "missing-parent", "state.json"));
  assert.throws(() => controller.setAutoEntry(true));
  assert.deepEqual(controller.snapshot(), {
    autoEntry: false,
    autoPositionManagement: false,
    emergencyStop: true,
  });
  assert.throws(() => controller.setEmergencyStop(false));
  assert.equal(controller.canExecute(), false);
});
