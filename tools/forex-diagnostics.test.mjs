// Offline diagnostics tests. No runtime entry point, model, broker or account state is loaded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiBudgetGuard } from "../dist/forex/ai-budget.js";
import { ForexDeskRunner, deskPrompt } from "../dist/forex/desk-runner.js";
import { createForexCatalog, deskProposalInstructions } from "../dist/forex/catalog.js";
import { contextFixture, snapshotFixture, ready, reportsFor, riskRun, sizeArgs, sized } from "./forex-context-fixture.mjs";
import { dashboard } from "./forex-web-fixture.mjs";
import { formatDeskEvent } from './deepseek-profile.mjs';

const start = Date.UTC(2026, 0, 5, 12, 14, 59);
const snapshotTool = "mt5_get_market_snapshot";
const agents = Array.from({ length: 8 }, (_, i) => `specialist-${i}`);
const approval = { decision: "RISK_APPROVED", approved: true, volume: 0.1 };
const buyPlan = { ...ready("SIM"), take_profit: [12] };
const sellPlan = { ...ready("SIM", "SELL", 10, 11), take_profit: [9] };
const conditionalPlan = {
  ...ready("SIM"),
  take_profit: [12],
  status: "CONDITIONAL",
  trigger: null,
  conditions: ["Chờ nến M15 đóng trên mức vào lệnh"],
};
const decisionLine = (plan) => `FINAL_DECISION: ${JSON.stringify(plan)}`;
const holdAnswer = 'FINAL_DECISION: {"symbol":"SIM","decision":"HOLD","entry":null,"stop_loss":null,"take_profit":[]}';
const allowedCalls = ["mt5_poll_state", snapshotTool, "mt5_calculate_position_size"];

async function simulate({
  answer = decisionLine(buyPlan), answers = [answer], plan = buyPlan, risk = approval,
  reports = agents, trader = true, contextAge = 0, analysisMs = 0, regimes,
  maxRunsPerDay = 1, runs = 1, preflight = true, observations = {}, gaps = {}, gapDetails, denial,
} = {}) {
  const symbol = plan.symbol;
  let now = start;
  let runIndex = 0;
  let analyses = 0;
  let inPreflight = false;
  const events = [];
  const calls = [];
  const runner = new ForexDeskRunner({
    symbols: [symbol],
    limitOrders: plan.order_type === 'LIMIT',
    now: () => now,
    requiredAgents: agents,
    budget: new AiBudgetGuard({ maxRunsPerDay, maxTokensPerDay: 100 }),
    emit(event) {
      events.push(event);
    },
    mt5: {
      async callTool(name, args) {
        if (inPreflight && name === "mt5_calculate_position_size") return denial ?? sized(args, now);
        if (name === "mt5_get_market_context") {
          const context = contextFixture(symbol, now - contextAge);
          Object.assign(context.quality.gaps, gaps);
          if (gapDetails) context.quality.gap_details = gapDetails;
          if (regimes) {
            for (const tf of ["H4", "H1", "M15"]) context.regime[tf].regime = regimes[tf] ?? context.regime[tf].regime;
          }
          return context;
        }
        calls.push(name);
        if (name === snapshotTool) return snapshotFixture(symbol, now);
        if (name === "mt5_poll_state") {
          return {
            symbols: {
              [symbol]: {
                ok: true,
                fee_check: { status: "OK", unit_confirmed: true },
                h1_valid: true,
                h1_stale: false,
                tick_fresh: true,
                tick_time_utc: new Date(now).toISOString(),
                problems: [],
                last_closed_h1_open_utc: "2026-01-05T11:00:00Z",
              },
            },
          };
        }
        assert.equal(name, "mt5_calculate_position_size");
        const { decision, approved, volume, ...echo } = sized(args, now);
        return { ...echo, ...risk };
      },
    },
    async analyze(_prompt, signal, _progress, tools) {
      const currentAnswer = answers[runIndex] ?? answer;
      if (preflight) {
        inPreflight = true;
        await tools.callTool("mt5_calculate_position_size", sizeArgs(plan), signal, riskRun, plan.proposal_id);
        inPreflight = false;
      }
      analyses++;
      now += analysisMs;
      const report = reportsFor(plan);
      if (!trader) delete report.traderReport;
      runIndex++;
      return {
        ...report, ...observations,
        answer: currentAnswer,
        agents: reports,
        status: "completed",
        usage: { inputTokens: 2, outputTokens: 1 },
      };
    },
  });
  await runner.pollOnce();
  for (let i = 0; i < runs; i++) {
    assert.equal(runner.analyzeNow({ symbol }).started, true, `run ${i + 1} should start`);
    await runner.idle();
  }
  assert.equal(analyses, runs);
  assert.ok(calls.every((name) => allowedCalls.includes(name)));
  return {
    runner,
    events,
    calls,
    signal: events.find(event => event.type === 'signal')?.signal,
    signals: events.filter((event) => event.type === "signal").map((event) => event.signal),
    status: runner.analysisStatus()[0],
  };
}

test('V3.2.1 Main and Trader receive the same strict limits and price-side rules', () => {
  const main=deskPrompt('BTCUSDc','test',{},new Date(start).toISOString());
  const trader=createForexCatalog({agents:[],skills:[],notices:[]},'FLAT').agents.find(a=>a.name==='fx-trader-agent');
  for(const prompt of [main,trader.prompt]) {
    assert.ok(prompt.includes(deskProposalInstructions));
    assert.match(prompt,/at most 8 strings, each at most 240 UTF-16/);
    assert.match(prompt,/BUY: Ask, SELL: Bid/);
    assert.match(prompt,/Never switch types or move entry/);
  }
});

test('BTC: even a successful trial cannot rescue FORMAT or activate CONDITIONAL', async()=>{
  for(const n of [240,241,315]) {
    const plan={...conditionalPlan,symbol:'BTCUSDc',decision:'SELL',order_type:'LIMIT',entry:96000,stop_loss:97000,
      take_profit:[94000],conditions:['a','b','c','d','e','x'.repeat(n)]};
    const {signal,status,calls}=await simulate({plan,answer:decisionLine(plan)});
    assert.equal(status.holdStage,n===240?'CONDITIONAL':'FORMAT');
    assert.equal(signal.final,'HOLD');assert.equal(signal.volume,null);
    assert.equal(signal.finalCheck.status,'NOT_CHECKED');assert.deepEqual(calls,['mt5_poll_state']);
    assert.equal(signal.prechecks[0].matches,n===240);
    if(n>240) assert.equal(signal.ai,null);
  }
});

test('XAU: rejected trial with Main HOLD is not a matching rejection; keep the H1 gap',async()=>{
  const symbol='XAUUSDc', plan={...sellPlan,symbol,order_type:'LIMIT',entry:4001.01,stop_loss:4011,take_profit:[3981]};
  const denial={decision:'HOLD',approved:false,checks:[{check:'entry_near_market',passed:false,
    detail:'entry 101.0 points from executable price 4000 (limit 100)'}]};
  const observations={gapSamples:{H1:{count:1,close:Date.UTC(2026,0,5,12),hint:'SESSION_POSSIBLE'}},
    challenger:{run:riskRun,report:'RISK_VERDICT: {"proposal_id":"p1","verdict":"REJECTED"}'}};
  for(const matched of [false,true]) {
    const {signal,status,calls}=await simulate({plan,denial,observations,gaps:{H1:1},
      answer:decisionLine(matched?plan:{symbol,decision:'HOLD'})});
    assert.equal(status.holdStage,matched?'PRECHECK_REJECTED':'PREFLIGHT');
    assert.equal(signal.displayStatus,'BLOCKED');assert.equal(signal.final,'HOLD');assert.equal(signal.volume,null);
    assert.equal(signal.finalCheck.status,'NOT_CHECKED');assert.deepEqual(calls,['mt5_poll_state']);
    assert.equal(status.frameShadow.gapHints.H1,'SESSION_POSSIBLE');assert.equal(status.frameShadow.frames.H1,'UNAVAILABLE');
    const e=status.holdEvidence;
    assert.deepEqual([e.matching,e.rejected,e.trials,e.trialRejected],matched?[1,1,0,0]:[0,0,1,1]);
    assert.equal(e.trader,'SELL');assert.equal(e.main,matched?'SELL':'HOLD');
    assert.equal(signal.prechecks[0].orderType,'LIMIT');
    const d=dashboard();
    await d.send({liveSession:'fixture',markets:[status],positions:[],signals:[signal],paused:false,tradingEnabled:true,
      autoTrade:false,autoPositionManagement:false,emergencyStop:false});
    const text=d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
    assert.match(text,/Khoảng trống nến · H1: 1 \(khớp lịch nghỉ tham chiếu, chưa xác nhận từ broker\)/);
    assert.match(text,matched?/Kiểm tra sơ bộ khớp: 1 · từ chối: 1/:/Thử nghiệm .*từ chối: 1.*Kiểm tra sơ bộ khớp: 0 · từ chối: 0/);
    assert.match(d.el('signals').textContent,matched?/khớp: 1 lượt · 1 bị từ chối/:/khớp: 0 lượt · 0 bị từ chối.*Thử nghiệm .*1 bị từ chối/);
  }
});

test("a complete team answering HOLD is AI_HOLD, not a missing Trader or blocked roster", async () => {
  const { signal, status, calls } = await simulate({ answer: holdAnswer, preflight: false });
  assert.equal(status.holdStage, "AI_HOLD");
  assert.equal(signal.final, "HOLD");
  assert.equal(signal.displayStatus, "HOLD");
  assert.equal(signal.volume, null);
  assert.deepEqual(calls, ["mt5_poll_state"]);
});

test('HOLD evidence distinguishes Trader from Main and does not invent an explanation', async () => {
  for (const [prefix,expected] of [['',null],['HOLD_REASON: WAIT_SETUP\n','WAIT_SETUP'],['HOLD_REASON: private prose\n',null]]) {
    const {status,signal,calls}=await simulate({answer:prefix+holdAnswer,preflight:false});
    const e=status.holdEvidence;
    assert.equal(e.reason,expected); assert.equal(e.main,'HOLD'); assert.equal(e.trader,'BUY');
    assert.equal(e.finalCheck,'NOT_CHECKED'); assert.equal(e.challenger,false);
    assert.ok(!JSON.stringify(e).includes('private prose')); assert.ok(!('holdEvidence' in signal));
    assert.deepEqual(calls,['mt5_poll_state']);
  }
});

test('V3.2: no directional result with unknown or occupied exposure, FLAT cannot replace sizing', async () => {
  for (const [exposure,exposureAfter] of [['UNKNOWN','FLAT'],['FLAT','OCCUPIED'],['FLAT','UNKNOWN'],['OCCUPIED','FLAT'],['FLAT',undefined]]) {
    const {status,signal,calls}=await simulate({observations:{exposure,exposureAfter}});
    assert.equal(status.holdStage,'EXPOSURE'); assert.equal(signal.final,'HOLD');
    assert.deepEqual(calls,['mt5_poll_state']);
  }
  const observations={exposure:'FLAT',exposureAfter:'FLAT'};
  assert.equal((await simulate({observations,preflight:false})).signal.final,'HOLD');
  assert.equal((await simulate({observations})).signal.final,'BUY');
});

test('V3.2: duplicate history is bounded, filtered, read-only and visible without treating a possible closure as valid',async()=>{
  const answers=Array(11).fill('WAIT_FOR: private prose\n'+holdAnswer);
  answers[9]='WAIT_FOR: RETEST\n'+holdAnswer;
  answers[10]='HOLD_REASON: WAIT_CONFIRMATION\nWAIT_FOR: M15_CLOSE_ABOVE\n'+holdAnswer;
  const close=Date.UTC(2026,0,5,12);
  const {status,runner,signals,events}=await simulate({answers,preflight:false,maxRunsPerDay:12,runs:11,gaps:{H1:1,H4:2},
    observations:{exposure:'FLAT',exposureAfter:'FLAT',traderReport:holdAnswer.replace('FINAL_DECISION','TRADER_PROPOSAL'),
      gapSamples:{H1:{count:1,close,hint:'WEEKEND_POSSIBLE'},H4:{count:1,close,hint:'WEEKEND_POSSIBLE'}}}});
  assert.equal(signals.length,1); assert.equal(status.holdHistory.length,10);
  const logs=events.filter(e=>e.holdTrace).map(formatDeskEvent);
  assert.equal(logs.length,11);assert.match(logs[0],/"stage":"AI_HOLD"/);
  assert.match(logs.at(-1),/^duplicate-suppressed SIM .*WAIT_CONFIRMATION.*M15_CLOSE_ABOVE/);
  assert.doesNotMatch(logs.join(' '),/private prose|FLAT|exposure/);
  assert.equal(status.holdHistory[0].duplicate,true); assert.equal(status.holdHistory[1].wait,'RETEST');
  assert.equal(status.holdHistory[2].wait,null); assert.ok(!JSON.stringify(status).includes('private prose'));
  assert.equal(status.frameShadow.pattern,'MISSING'); assert.equal(status.frameShadow.gapHints.H4,'UNKNOWN');
  assert.equal(status.frameShadow.gapHints.H1,'WEEKEND_POSSIBLE');
  const d=dashboard();
  await d.send({liveSession:'fixture',markets:[status],positions:[],signals:[],paused:false,tradingEnabled:true,
    autoTrade:false,autoPositionManagement:false,emergencyStop:false});
  const text=d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
  for(const label of ['V3.5 · Chẩn đoán HOLD','không có đề xuất để duyệt','trùng','M15 đóng trên','có thể nghỉ cuối tuần','không phải phê duyệt']) assert.ok(text.includes(label),label);
  status.holdHistory[0].wait='tamper';assert.equal(runner.analysisStatus()[0].holdHistory[0].wait,'M15_CLOSE_ABOVE');
});

test("a missing Trader report is blocked at TRADER, not mislabelled AI_HOLD", async () => {
  const { signal, status, calls } = await simulate({ trader: false });
  assert.equal(status.holdStage, "TRADER");
  assert.equal(signal.displayStatus, "BLOCKED");
  assert.equal(signal.final, "HOLD");
  assert.equal(signal.volume, null);
  assert.deepEqual(calls, ["mt5_poll_state"]);
});

test("an invalid eight-agent roster is blocked at TEAM and adds no frame count", async () => {
  for (const [label, reports] of [
    ["duplicate appended", [...agents, agents[0]]],
    ["missing replaced with duplicate", [...agents.slice(0, 7), agents[0]]],
  ]) {
    const { signal, status, calls } = await simulate({ reports });
    assert.equal(status.holdStage, "TEAM", label);
    assert.equal(status.frameShadow, undefined, label);
    assert.equal(signal.displayStatus, "BLOCKED", label);
    assert.equal(signal.final, "HOLD", label);
    assert.equal(signal.volume, null, label);
    assert.deepEqual(calls, ["mt5_poll_state"], label);
  }
});

test("a rejected final Risk Engine sizing is classified SIZING", async () => {
  const { signal, status, calls } = await simulate({ risk: { decision: "HOLD", approved: false } });
  assert.equal(status.holdStage, "SIZING");
  assert.equal(signal.displayStatus, "BLOCKED");
  assert.equal(signal.final, "HOLD");
  assert.equal(signal.volume, null);
  assert.equal(signal.finalCheck.status, "REJECTED");
  assert.deepEqual(calls, ["mt5_poll_state", snapshotTool, "mt5_calculate_position_size"]);
});

test("a CONDITIONAL proposal is a waiting state and never reaches sizing", async () => {
  const { signal, status, calls } = await simulate({
    plan: conditionalPlan,
    answer: decisionLine(conditionalPlan),
    preflight: false,
  });
  assert.equal(status.holdStage, "CONDITIONAL");
  assert.equal(status.result.conditional, true);
  assert.equal(signal.displayStatus, "CONDITIONAL");
  assert.equal(signal.final, "HOLD");
  assert.equal(signal.volume, null);
  assert.equal(signal.finalCheck.status, "NOT_CHECKED");
  assert.deepEqual(calls, ["mt5_poll_state"]);
});

test("H4/H1 pullback with opposite M15 keeps BUY and SELL unchanged; SELL is counterTrend", async () => {
  const regimes = { H4: "TRENDING_UP", H1: "TRENDING_UP", M15: "TRENDING_DOWN" };

  const buy = await simulate({ regimes });
  assert.equal(buy.signal.final, "BUY");
  assert.equal(buy.signal.displayStatus, "BUY");
  assert.equal(buy.signal.volume, 0.1);
  assert.equal(buy.status.frameShadow.pattern, "PULLBACK_CANDIDATE");
  assert.deepEqual(buy.status.frameShadow.frames, regimes);
  assert.equal(buy.status.frameShadow.counterTrend, null);
  assert.deepEqual(buy.status.frameShadow.counts, { total: 1, PULLBACK_CANDIDATE: 1 });

  const sell = await simulate({ regimes, plan: sellPlan, answer: decisionLine(sellPlan) });
  assert.equal(sell.signal.final, "SELL");
  assert.equal(sell.signal.displayStatus, "SELL");
  assert.equal(sell.signal.volume, 0.1);
  assert.equal(sell.status.frameShadow.pattern, "PULLBACK_CANDIDATE");
  assert.equal(sell.status.frameShadow.counterTrend, "SELL");
  assert.deepEqual(sell.status.frameShadow.counts, { total: 1, PULLBACK_CANDIDATE: 1, counterTrend: 1 });
});

test("H1/M15 opposite H4 is REVERSAL_CANDIDATE without changing the approved signal", async () => {
  const regimes = { H4: "TRENDING_UP", H1: "TRENDING_DOWN", M15: "TRENDING_DOWN" };
  const { signal, status } = await simulate({ regimes });
  assert.equal(signal.final, "BUY");
  assert.equal(signal.volume, 0.1);
  assert.equal(status.frameShadow.pattern, "REVERSAL_CANDIDATE");
  assert.deepEqual(status.frameShadow.frames, regimes);
  assert.equal(status.frameShadow.counterTrend, null);
  assert.deepEqual(status.frameShadow.counts, { total: 1, REVERSAL_CANDIDATE: 1 });
});

test("M15 rollover marks the observation MISSING without vetoing a fresh H4/H1 setup", async () => {
  const regimes = { H4: "TRENDING_UP", H1: "TRENDING_UP", M15: "TRENDING_DOWN" };
  const { signal, status } = await simulate({ regimes, contextAge: 28_000, analysisMs: 2_000 });
  assert.equal(signal.final, "BUY");
  assert.equal(signal.volume, 0.1);
  assert.equal(signal.quality.regimes.M15, "UNAVAILABLE");
  assert.equal(status.frameShadow.pattern, "MISSING");
  assert.equal(status.frameShadow.frames.M15, "UNAVAILABLE");
  assert.equal(status.frameShadow.frames.H4, "TRENDING_UP");
  assert.equal(status.frameShadow.frames.H1, "TRENDING_UP");
  assert.deepEqual(status.frameShadow.counts, { total: 1, MISSING: 1 });
});

test("frame counts add one sample per completed run and reads never inflate them", async () => {
  const { runner, events, signals } = await simulate({ runs: 2, maxRunsPerDay: 3 });
  const read = () => runner.analysisStatus()[0].frameShadow.counts;
  assert.deepEqual(read(), { total: 2, MIXED: 2 });
  const first = read();
  first.total = 99;
  first.MIXED = 42;
  for (let i = 0; i < 3; i++) assert.deepEqual(read(), { total: 2, MIXED: 2 });
  assert.equal(signals.length, 1, "an identical second run is deduplicated");
  assert.equal(events.filter((event) => event.type === "duplicate-suppressed").length, 1);
});

test("web diagnostics labels distinguish hold reasons, patterns, counter-trend and counts", async () => {
  const d = dashboard();
  const at = new Date(start).toISOString();
  const hold = (displayStatus) => ({ at, final: "HOLD", displayStatus, duplicate: false });
  const view = (pattern, frames, counts, counterTrend = null) => ({ pattern, frames, asOf: at, counts, counterTrend });
  const markets = [
    {
      symbol: "AIA", running: false, completed: 8, total: 8, holdStage: "AI_HOLD", result: hold("HOLD"),
      frameShadow: view("MISSING", { H4: "RANGING", H1: "RANGING", M15: "UNAVAILABLE" },
        { total: 4, MISSING: 1, PULLBACK_CANDIDATE: 2, REVERSAL_CANDIDATE: 1, counterTrend: 3 }),
    },
    {
      symbol: "TRD", running: false, completed: 8, total: 8, holdStage: "TRADER", result: hold("BLOCKED"),
      frameShadow: view("PULLBACK_CANDIDATE", { H4: "TRENDING_UP", H1: "TRENDING_UP", M15: "TRENDING_DOWN" },
        { total: 2, PULLBACK_CANDIDATE: 1, counterTrend: 1 }, "SELL"),
    },
    { symbol: "TEA", running: false, completed: 7, total: 8, holdStage: "TEAM", result: hold("BLOCKED") },
    {
      symbol: "SIZ", running: false, completed: 8, total: 8, holdStage: "SIZING", result: hold("BLOCKED"),
      frameShadow: view("REVERSAL_CANDIDATE", { H4: "TRENDING_UP", H1: "TRENDING_DOWN", M15: "TRENDING_DOWN" },
        { total: 1, REVERSAL_CANDIDATE: 1 }),
    },
    { symbol: "CON", running: false, completed: 8, total: 8, holdStage: "CONDITIONAL", result: hold("CONDITIONAL") },
  ];
  await d.send({
    liveSession: "fixture", markets, positions: [], signals: [], paused: false, tradingEnabled: true,
    autoTrade: false, autoPositionManagement: false, emergencyStop: false,
  });
  const rows = d.el("market-list").children;
  assert.equal(rows.length, markets.length);
  const text = (i) => rows[i].children[1].children.map((child) => child.textContent).join(" ");

  const aiHold = text(0);
  assert.match(aiHold, /Lượt vừa rồi: AI chọn HOLD, không đề xuất vào lệnh/);
  assert.match(aiHold, /Chỉ quan sát · H4 đi ngang · H1 đi ngang · M15 thiếu dữ liệu — Thiếu dữ liệu đồng bộ/);
  assert.match(aiHold, /Từ khi mở Desk: 4 lượt · có thể hồi 2 · có thể đảo chiều 1 · đề xuất ngược hai khung lớn 3/);

  const trader = text(1);
  assert.match(trader, /Lượt vừa rồi: Đề xuất không khớp Trader/);
  assert.match(trader, /Ba khung · H4 tăng · H1 tăng · M15 giảm — M15 ngược H4 và H1, có thể là nhịp hồi/);
  assert.match(trader, /Đề xuất SELL ngược cả H4 và H1\./);
  assert.match(trader, /Từ khi mở Desk: 2 lượt · có thể hồi 1 · có thể đảo chiều 0 · đề xuất ngược hai khung lớn 1/);

  const team = text(2);
  assert.match(team, /Lượt vừa rồi: Chưa đủ đúng 8 báo cáo riêng biệt/);
  assert.doesNotMatch(team, /Chỉ quan sát/);

  const sizing = text(3);
  assert.match(sizing, /Lượt vừa rồi: Risk Engine từ chối khối lượng cuối/);
  assert.match(sizing, /Ba khung · H4 tăng · H1 giảm · M15 giảm — H1 và M15 ngược H4, chưa xác nhận đảo chiều/);
  assert.match(sizing, /Từ khi mở Desk: 1 lượt · có thể hồi 0 · có thể đảo chiều 1 · đề xuất ngược hai khung lớn 0/);
  assert.doesNotMatch(sizing, /Đề xuất .* ngược cả H4 và H1/);

  const conditional = text(4);
  assert.match(conditional, /Lượt vừa rồi: Còn điều kiện vào lệnh/);
  assert.doesNotMatch(conditional, /Chỉ quan sát/);
  assert.deepEqual(d.posts, []);
});

test('scheduled weekend/session breaks do not make frames unavailable; missing bars still do', async () => {
  const detail = (kind, missing=1) => ({kind, missing,
    from_utc:'2026-01-02T21:00:00Z', to_utc:'2026-01-04T22:00:00Z'});
  const scheduled = await simulate({gaps:{H4:1,H1:1,M15:1}, gapDetails:{
    H4:[detail('WEEKEND_GAP',12)], H1:[detail('SESSION_BREAK')], M15:[detail('SESSION_BREAK',4)]}});
  assert.notEqual(scheduled.status.frameShadow.pattern, 'MISSING');
  assert.deepEqual(scheduled.status.frameShadow.blockingGaps, {H4:0,H1:0,M15:0});
  assert.ok(Object.values(scheduled.status.frameShadow.frames).every(f => f !== 'UNAVAILABLE'));

  const missing = await simulate({gaps:{H1:1}, gapDetails:{H4:[], H1:[detail('MISSING_BARS',3)], M15:[]}});
  assert.equal(missing.status.frameShadow.pattern, 'MISSING');
  assert.equal(missing.status.frameShadow.frames.H1, 'UNAVAILABLE');
  assert.equal(missing.status.frameShadow.blockingGaps.H1, 1);
  assert.equal(missing.status.frameShadow.gapDetails.H1[0].kind, 'MISSING_BARS');

  // Incomplete evidence stays fail-closed: counted breaks without details still block.
  const unexplained = await simulate({gaps:{H1:1}});
  assert.equal(unexplained.status.frameShadow.pattern, 'MISSING');
  assert.equal(unexplained.status.frameShadow.blockingGaps.H1, 1);
});
