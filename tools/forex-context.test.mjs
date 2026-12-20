import assert from "node:assert/strict";
import { test } from "node:test";
import { AiBudgetGuard } from "../dist/forex/ai-budget.js";
import { createForexCatalog, FOREX_AGENT_NAMES } from "../dist/forex/catalog.js";
import { ForexDeskRunner } from "../dist/forex/desk-runner.js";
import { contextSession, validContext } from "../dist/forex/market-context.js";
import { defaultPython, MT5_ALLOWED_TOOLS, Mt5McpClient } from "../dist/forex/mt5-mcp-client.js";
import { createMt5Tools } from "../dist/forex/mt5-tools.js";
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from "./forex-context-fixture.mjs";

const symbol = "EURUSDc";
const tool = "mt5_get_market_context";
const now = Date.UTC(2026, 0, 5, 12);

test("all 8 agents have the context tool, none have execution tools", () => {
  assert.ok(MT5_ALLOWED_TOOLS.has(tool));
  const agents = createForexCatalog().agents.filter((a) => FOREX_AGENT_NAMES.includes(a.name));
  assert.equal(agents.length, 8);
  const lists = [
    createMt5Tools({ callTool: async () => assert.fail() }).map((t) => t.name),
    ...agents.map((a) => a.tools),
  ];
  for (const names of lists) {
    assert.ok(names.includes(tool));
    assert.ok(
      !names.some((n) => ["mt5_place_order", "mt5_modify_position", "mt5_close_position"].includes(n)),
    );
  }
});

test("shared context isolates consumers, expires and never serves a stale copy on error", async () => {
  let calls = 0;
  let clock = now;
  const session = contextSession(
    {
      async callTool(name) {
        assert.equal(name, tool);
        if (++calls > 1) throw Error("unavailable");
        return contextFixture(symbol, now);
      },
    },
    symbol,
    () => clock,
  );
  const readers = await Promise.all(FOREX_AGENT_NAMES.map(() => session.tools.callTool(tool, { symbol })));
  assert.equal(calls, 1);
  readers[0].quality.gaps.M15++;
  assert.equal(readers[1].quality.gaps.M15, 0);
  clock += 30000;
  assert.equal(await session.load(), null);
  assert.equal(calls, 2);
  assert.equal(session.issue(), "DATA_HOLD");
  for (const invalid of [
    { symbol: "OTHER" },
    { status: "UNAVAILABLE" },
    { account: 1 },
    { watchlist: [{}] },
    { expires_utc: new Date(now + 31000).toISOString() },
  ]) {
    assert.equal(validContext({ ...contextFixture(symbol, now), ...invalid }, symbol, now), null);
  }
});

function desk(mode, overrides = {}) {
  const events = [];
  const calls = [];
  const budget = new AiBudgetGuard({ maxRunsPerDay: 2, maxTokensPerDay: 1000 });
  const runner = new ForexDeskRunner({
    symbols: [symbol],
    requiredAgents: FOREX_AGENT_NAMES,
    now: () => now,
    emit: (e) => events.push(e),
    budget,
    analyzeOnStart: true,
    mt5: {
      async callTool(name, args) {
        calls.push(name);
        if (name === "mt5_poll_state" && overrides.beforePoll) await overrides.beforePoll();
        if (name === "mt5_poll_state")
          return {
            symbols: {
              [symbol]: {
                ok: true,
                problems: [],
                h1_valid: true,
                h1_stale: false,
                tick_fresh: true, tick_time_utc: new Date(now).toISOString(),
                last_closed_h1_open_utc: "2026-01-05T11:00:00Z",
                fee_check:
                  mode === "fee"
                    ? { status: "BLOCKED", reason: "unconfirmed" }
                    : { status: "OK", unit_confirmed: true },
              },
            },
          };
        if (name === tool) {
          if (overrides.context) return overrides.context();
          if (mode === "stale") return contextFixture(symbol, now - 40000);
          const c = contextFixture(symbol, now);
          c.watchlist.push({
            kind: "RANGE_REVERSAL",
            side: "LONG",
            timeframe: "M15",
            as_of_utc: c.regime.M15.as_of_utc,
            status: "WATCHLIST",
            evidence: "OUTER_FIFTH_RECLAIMED",
            trigger: 11,
            invalidation: 9,
            stop: 8,
          });
          return c;
        }
        if (name === "mt5_get_market_snapshot") return snapshotFixture(symbol, now);
        if (name === "mt5_calculate_position_size")
          return overrides.size?.(args) ?? { decision: "HOLD", approved: false, reasons: ["limit"] };
        assert.fail(name);
      },
    },
    async analyze(_prompt, signal, _progress, tools) {
      calls.push("AI");
      assert.equal((await tools.callTool(tool, { symbol }, signal)).status, "OK");
      if (overrides.analyze) return overrides.analyze(tools);
      if (mode === "risk") await tools.callTool("mt5_calculate_position_size", sizeArgs(ready(symbol, "BUY", 11, 8)), signal, riskRun, "p1");
      if (mode === "earlyRisk") await tools.callTool("mt5_calculate_position_size", { symbol }, signal);
      return {
        agents: FOREX_AGENT_NAMES,
        status: "completed",
        usage: { inputTokens: 1, outputTokens: 1 },
        ...reportsFor(ready(symbol, "BUY", 11, 8)),
        answer: `FINAL_DECISION: ${JSON.stringify(mode === "risk" ? ready(symbol, "BUY", 11, 8) : { symbol, decision: "HOLD" })}`,
      };
    },
  });
  return { runner, calls, budget, events };
}

test("denied model reports an error, not a market HOLD", async () => {
  const { runner, events } = desk("denied", { analyze: async () => ({ status: "failed", modelDenied: true,
    agents: [], usage: {inputTokens: 0, outputTokens: 0}, answer: "" }) });
  await runner.pollOnce(); await runner.idle();
  assert.match(runner.analysisStatus()[0].failureReason, /API/);
  assert.equal(events.some(e => e.type === "signal"), false);
});

test("a rejected alternative does not veto an approved proposal; final sizing is still mandatory", async () => {
  for (const mode of ["BUY", "SELL", "same", "unverified", "finalDenied"]) {
    const decision = mode === "SELL" ? "SELL" : "BUY";
    const stop = decision === "BUY" ? 8 : 13;
    let checks = 0;
    const { runner, events } = desk(mode, {
      size: (args) => (++checks === 1 || (checks === 3 && mode === "finalDenied"))
        ? {decision:"HOLD", approved:false} : sized(args, now),
      async analyze(tools) {
        const args = {symbol, side:decision.toLowerCase(), entry_price:11, stop_loss_price:stop};
        await tools.callTool("mt5_calculate_position_size", {...args, entry_price:mode === "same" ? 11 : 10});
        if (mode !== "unverified") await tools.callTool("mt5_calculate_position_size", args, undefined, riskRun, "p1");
        return {agents:FOREX_AGENT_NAMES, status:"completed", usage:{inputTokens:1,outputTokens:1},
          ...reportsFor(ready(symbol, decision, 11, stop)), answer:`FINAL_DECISION: ${JSON.stringify(ready(symbol, decision, 11, stop))}`};
      }
    });
    await runner.pollOnce(); await runner.idle();
    const s = events.find(e => e.type === "signal").signal;
    assert.equal(s.final, mode === decision ? decision : "HOLD", mode);
    assert.equal(s.volume,mode === decision ? 0.1 : null);
    assert.equal(checks, mode === "unverified" ? 1 : mode === "same" ? 2 : 3);
  }
});

test("missing fees allow manual analysis, but prevent scheduling and approving orders", async () => {
  const { runner, calls, budget, events } = desk("fee", {
    analyze: async () => ({
      status: "completed",
      agents: FOREX_AGENT_NAMES,
      usage: { inputTokens: 1, outputTokens: 1 },
      answer: `FINAL_DECISION: ${JSON.stringify(ready(symbol, "BUY", 11, 8))}`,
    }),
  });
  await runner.pollOnce();
  await runner.idle();
  assert.equal(budget.snapshot().runs, 0);
  assert.equal(runner.analysisStatus()[0].dataIssue, null);
  assert.match(runner.analysisStatus()[0].feeIssue, /unconfirmed/);
  assert.equal(runner.analyzeNow({ symbol }).started, true);
  await runner.idle();
  const { signal } = events.find(e => e.type === "signal");
  assert.equal(signal.agentsConsulted.length, 8);
  assert.equal(signal.ai.decision, "BUY");
  assert.equal(signal.final, "HOLD");
  assert.equal(signal.displayStatus, "BLOCKED");
  assert.equal(signal.volume, null);
  assert.equal(calls.includes("mt5_calculate_position_size"), false);
});

test("a good H1 poll preserves the last full-context failure until a new run", async () => {
  let recovered = false;
  const { runner, calls, budget, events } = desk("diagnostic", {
    context: () => recovered ? contextFixture(symbol, now)
      : { schema_version: 1, status: "UNAVAILABLE", reason: "H4_STALE" },
  });
  await runner.pollOnce(); await runner.idle();
  const reason = runner.analysisStatus()[0].result.dataReason;
  assert.match(reason, /H4.*quá hạn/);
  assert.deepEqual(events.find(e => e.type === "data-hold").reasons, [reason]);
  await runner.pollOnce(); await runner.idle();
  const status = runner.analysisStatus()[0];
  assert.equal(status.dataIssue, null);
  assert.equal(status.result.dataReason, reason);
  assert.equal(events.filter(e => e.type === "data-ok").length, 1, "a healthy poll is not context recovery");
  assert.equal(status.completed, 0);
  assert.equal(budget.snapshot().runs, 0);
  assert.equal(calls.includes("AI"), false);
  recovered = true;
  assert.equal(runner.analyzeNow({ symbol }).started, true);
  await runner.idle();
  assert.equal(runner.analysisStatus()[0].completed, 8);
  assert.equal(runner.analysisStatus()[0].result.dataReason, undefined);
});

test("a poll started before a context failure cannot announce recovery or unblock the symbol", async () => {
  let release, rejectContext;
  const context = new Promise(resolve => { rejectContext = resolve; });
  let polls = 0;
  const { runner, events, calls } = desk("overlap", {
    context: () => context,
    beforePoll: () => ++polls === 2 ? new Promise(resolve => { release = resolve; }) : undefined,
  });
  await runner.pollOnce();
  const earlierPoll = runner.pollOnce();
  rejectContext({ schema_version: 1, status: "UNAVAILABLE", reason: "FUTURE_TICK" });
  await runner.idle();
  release(); await earlierPoll;
  assert.match(runner.analysisStatus()[0].dataIssue, /FUTURE_TICK/);
  assert.equal(runner.analyzeNow({ symbol }).started, false);
  await runner.pollOnce(); await runner.idle();
  assert.equal(runner.analysisStatus()[0].dataIssue, null);
  assert.match(runner.analysisStatus()[0].result.dataReason, /FUTURE_TICK/);
  assert.equal(events.filter(e => e.type === "data-ok").length, 1);
  assert.equal(calls.includes("AI"), false);
});

test("context diagnostics are local and never echo untrusted errors to agents or events", async () => {
  for (const context of [
    () => { throw Error("PRIVATE"); },
    () => ({ schema_version: 1, status: "UNAVAILABLE", reason: "PRIVATE" }),
    () => ({ ...contextFixture(symbol, now), private: "PRIVATE" }),
  ]) {
    const { runner, calls, events } = desk("diagnostic", { context });
    await runner.pollOnce(); await runner.idle();
    assert.equal(runner.analysisStatus()[0].result.displayStatus, "DATA_HOLD");
    assert.doesNotMatch(JSON.stringify([events, runner.analysisStatus()]), /PRIVATE/);
    assert.equal(calls.includes("AI"), false);
  }
});

test("stale context still prevents analysis and reuse", async () => {
  const { runner, calls, budget } = desk("stale");
  await runner.pollOnce();
  await runner.idle();
  assert.equal(runner.analyzeNow({ symbol }).started, false);
  assert.match(runner.analysisStatus()[0].dataIssue, /DATA_HOLD/);
  assert.equal(calls.includes("AI"), false);
  assert.equal(budget.snapshot().runs, 0);
});

test("watch levels and preflight rejections cannot generate sized decisions", async () => {
  for (const mode of ["watch", "risk", "earlyRisk"]) {
    const { runner, calls, events } = desk(mode);
    await runner.pollOnce();
    await runner.idle();
    const s = events.find((e) => e.type === "signal").signal;
    assert.equal(s.final, "HOLD");
    assert.equal(s.volume, null);
    assert.equal(s.displayStatus, mode === "watch" ? "WATCHLIST" : "BLOCKED");
    assert.equal(s.watchlist.length, mode === "watch" ? 1 : 0);
    assert.equal(calls.filter((n) => n === tool).length, 1);
    assert.equal(calls.filter((n) => n === "mt5_calculate_position_size").length, mode === "watch" ? 0 : 1);
  }
});

test("entry distance is shown in Vietnamese for both an exploratory and final rejection", async () => {
  const detail = "entry 480.0 points from executable price 95000 (limit 300)";
  const denial = {
    decision: "HOLD", approved: false, reasons: [detail],
    checks: [{ check: "entry_near_market", passed: false, detail }],
  };
  for (const exploratory of [true, false]) {
    const { runner, events, calls } = desk("risk", {
      size: (args) => !exploratory && calls.filter((n) => n === "mt5_calculate_position_size").length === 1 ? sized(args, now) : denial,
      async analyze(tools) {
        const p = ready(symbol, "BUY", 11, 8);
        await tools.callTool("mt5_calculate_position_size", sizeArgs(p), undefined, riskRun, p.proposal_id);
        return { agents: FOREX_AGENT_NAMES, status: "completed", usage: { inputTokens: 1, outputTokens: 1 },
          ...reportsFor(p), answer: `FINAL_DECISION: ${JSON.stringify(exploratory ? {symbol, decision:"HOLD"} : p)}` };
      },
    });
    await runner.pollOnce();
    await runner.idle();
    const { signal } = events.find((e) => e.type === "signal");
    assert.equal(signal.displayStatus, "BLOCKED");
    assert.equal(signal.final, "HOLD");
    assert.equal(signal.volume, null);
    assert.equal(calls.filter((name) => name === "mt5_calculate_position_size").length, exploratory ? 1 : 2);
    assert.match(signal.reasons.join(" "), /Điểm vào quá xa.*480 điểm, tối đa 300 điểm/);
    assert.equal(signal.reasons.join(" ").includes(detail), false);
    assert.equal(signal.reasons.join(" ").includes("Phương án thử gần nhất"), exploratory);
  }
});

// Real adapter, isolated local Python stub. No broker library, terminal or network.
test("MCP spawn passes exact synthetic suffix and currency through to RiskConfig", async (t) => {
  const key = "MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDTEST";
  const saved = [key, "MT5_COSTS_CURRENCY"].map((k) => [k, process.env[k]]);
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env[key] = "3.125";
  process.env.MT5_COSTS_CURRENCY = "TEST";
  const stub = `import json,sys,os
sys.path.insert(0,os.path.abspath('mt5-bridge'))
from risk_engine import RiskConfig
for line in sys.stdin:
 msg=json.loads(line)
 if 'id' not in msg: continue
 if msg['method']=='initialize': result={'protocolVersion':'2024-11-05'}
 else:
  c=RiskConfig.for_symbol('BTCUSDtest',0.01)
  result={'structuredContent':{'ok':c.costs_per_lot==3.125 and c.fee_issue('TEST') is None}}
 print(json.dumps({'id':msg['id'],'jsonrpc':'2.0','result':result}),flush=True)`;
  const client = new Mt5McpClient({ command: defaultPython(), args: ["-I", "-u", "-c", stub] });
  t.after(() => client.close());
  assert.deepEqual(await client.callTool("mt5_health_check", {}), { ok: true });
});
