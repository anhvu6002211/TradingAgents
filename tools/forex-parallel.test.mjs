// Offline regression checks: node --test tools/forex-parallel.test.mjs after building.
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { AiBudgetGuard } from "../dist/forex/ai-budget.js";
import { ForexDeskRunner } from "../dist/forex/desk-runner.js";
import { startWebServer } from "../dist/forex/web.js";
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from "./forex-context-fixture.mjs";

const symbols = ["EURUSDc", "GBPUSDc", "XAUUSDc", "BTCUSDc"];
const agents = Array.from({ length: 8 }, (_, i) => `specialist-${i}`);
const all = { all: true };
function fixture(maxRunsPerDay = Infinity) {
  const clock = { now: Date.UTC(2026, 0, 5, 12) };
  const feed = Object.fromEntries(
    symbols.map((symbol) => [
      symbol,
      {
        ok: true,
        fee_check: { status: "OK", unit_confirmed: true },
        h1_valid: true,
        h1_stale: false,
        tick_fresh: true,
        problems: [],
        last_closed_h1_open_utc: new Date(clock.now - 3600000).toISOString(),
      },
    ]),
  );
  const jobs = new Map();
  const sizing = new Set();
  const budget = new AiBudgetGuard({ maxRunsPerDay, maxTokensPerDay: Infinity });
  const runner = new ForexDeskRunner({
    symbols,
    requiredAgents: agents,
    now: () => clock.now,
    budget,
    emit() {},
    mt5: {
      async callTool(name, args) {
        if (name === "mt5_get_market_context") return contextFixture(args.symbol, clock.now);
        if (name === "mt5_get_market_snapshot") return snapshotFixture(args.symbol, clock.now);
        if (name === "mt5_poll_state") {
          if (clock.offline) throw new Error("offline");
          const symbols = structuredClone(feed);
          for (const row of Object.values(symbols)) row.tick_time_utc = new Date(clock.now).toISOString();
          return { symbols };
        }
        assert.equal(name, "mt5_calculate_position_size");
        if (!sizing.has(args.symbol)) {
          sizing.add(args.symbol);
          return sized(args, clock.now);
        }
        return { decision: "HOLD", approved: false, reasons: ["fake risk rejection"] };
      },
    },
    analyze(prompt, _signal, progress, tools) {
      const symbol = symbols.find((s) => prompt.includes(`for ${s}.`));
      assert.ok(symbol);
      const pending = Promise.withResolvers();
      jobs.set(symbol, {
        progress,
        fail: () => pending.reject(new Error("fake error")),
        async finish(decision = "HOLD") {
          const p = ready(symbol, decision);
          if (decision !== "HOLD") await tools.callTool("mt5_calculate_position_size", sizeArgs(p), _signal, riskRun, p.proposal_id);
          pending.resolve({
            ...reportsFor(p),
            answer: `FINAL_DECISION: ${JSON.stringify(decision === "HOLD" ? { symbol, decision } : p)}`,
            agents,
            status: "completed",
            usage: { inputTokens: 2, outputTokens: 1 },
          });
        },
      });
      return pending.promise;
    },
  });
  return { runner, jobs, clock, feed, budget };
}

test("single then batch: concurrent, no double start, independent progress, failures and risk verdict", async () => {
  const { runner, jobs, budget } = fixture();
  await runner.pollOnce();
  assert.deepEqual(runner.analyzeNow({ symbol: symbols[0] }).symbols, [symbols[0]]);
  assert.deepEqual(runner.analyzeNow(all).symbols, symbols.slice(1));
  await flush();
  assert.equal(jobs.size, 4);
  assert.equal(runner.analyzeNow(all).skipped.length, 4);
  jobs.get(symbols[1]).progress([agents[0], agents[0], agents[1], "main"]);
  assert.deepEqual(
    runner.analysisStatus().map((m) => m.completed),
    [0, 2, 0, 0],
  );
  jobs.get(symbols[3]).fail();
  jobs.get(symbols[2]).finish("BUY");
  jobs.get(symbols[1]).finish();
  jobs.get(symbols[0]).finish();
  await runner.idle();
  const rows = runner.analysisStatus();
  assert.equal(rows[3].failed, true);
  assert.equal(rows[2].result.final, "HOLD");
  assert.ok(
    runner.recentSignals().some((e) => e.signal.reasons.includes("Risk Engine: fake risk rejection")),
  );
  assert.equal(budget.snapshot().runs, 4);
  runner.analyzeNow({ symbol: symbols[0] });
  await flush();
  jobs.get(symbols[0]).finish();
  await runner.idle();
  assert.equal(runner.analysisStatus()[0].result.duplicate, true);
  assert.equal(runner.recentSignals().length, 3);
});

test("per-turn timing and usage stay with their market and reset before another analysis", async () => {
  const {runner, jobs, clock} = fixture();
  await runner.pollOnce();
  const symbol = symbols[0];
  runner.analyzeNow({symbol});
  await flush();
  const start = clock.now;
  clock.now += 1250;
  await jobs.get(symbol).finish();
  await runner.idle();
  const [row, untouched] = runner.analysisStatus();
  assert.equal(Date.parse(row.startedAt),start);
  assert.equal(Date.parse(row.result.at)-start,1250);
  assert.deepEqual(row.usage,{inputTokens:2,outputTokens:1});
  assert.equal(untouched.startedAt,null);
  assert.equal(untouched.usage,null);
  runner.analyzeNow({symbol});
  await flush();
  assert.equal(runner.analysisStatus()[0].usage,null);
  jobs.get(symbol).fail();
  await runner.idle();
  assert.equal(runner.analysisStatus()[0].usage,null);
});

test("no stale reuse after a bad poll, missing symbol, timeout, pause or disconnect", async () => {
  const { runner, feed, clock } = fixture();
  assert.equal(runner.analyzeNow(all).started, false);
  await runner.pollOnce();
  runner.paused = true;
  assert.equal(runner.analyzeNow(all).started, false);
  runner.paused = false;
  assert.equal(runner.analyzeNow({ symbol: "UNKNOWN" }).started, false);
  clock.now += 31000;
  assert.equal(runner.analyzeNow(all).started, false);
  feed[symbols[1]].tick_fresh = false;
  delete feed[symbols[2]];
  await runner.pollOnce();
  assert.deepEqual(
    runner.analysisStatus().map((r) => !r.dataIssue),
    [true, false, false, true],
  );
  clock.offline = true;
  await runner.pollOnce();
  assert.equal(runner.analyzeNow(all).started, false);
});

test("finite daily run limit is shared across scheduled and manual in-flight runs", async () => {
  const { runner, feed, jobs } = fixture(2);
  await runner.pollOnce();
  feed[symbols[1]].last_closed_h1_open_utc = "2026-01-05T12:00:00Z";
  await runner.pollOnce();
  await flush();
  assert.deepEqual([...jobs.keys()], [symbols[1]]);
  assert.deepEqual(runner.analyzeNow(all).symbols, [symbols[0]]);
  await flush();
  for (const job of jobs.values()) job.finish();
  await runner.idle();
  assert.equal(runner.analyzeNow(all).started, false);
});

test("isolated HTTP server: explicit targets only, partial eligibility and progress", async (t) => {
  const { runner, jobs, feed } = fixture();
  feed[symbols[3]].h1_stale = true;
  await runner.pollOnce();
  const web = startWebServer(
    {
      port: 0,
      runner,
      queue: { snapshot: () => ({ pending: [], outcomes: [], tradingEnabled: false }) },
      controller: { snapshot: () => ({}) },
      positions: () => [],
      signals: () => [],
      hasApiKey: () => false,
    },
    () => {},
  );
  t.after(() => web.close());
  await once(web.server, "listening");
  const base = `http://127.0.0.1:${web.server.address().port}`;
  const post = (target) =>
    fetch(`${base}/api/analyze-now`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(target),
    });
  for (const invalid of [{}, { all: false }, { all: true, symbol: symbols[0] }, { symbol: 1 }]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.equal(jobs.size, 0);
  const single = await (await post({ symbol: symbols[2] })).json();
  assert.deepEqual(single.symbols, [symbols[2]]);
  const batch = await (await post(all)).json();
  assert.deepEqual(batch.symbols, symbols.slice(0, 2));
  assert.equal(batch.skipped.length, 2);
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.markets.filter((m) => m.running).length, 3);
  assert.equal(state.mt5Ok, true);
  for (const job of jobs.values()) job.finish();
  await runner.idle();
});
