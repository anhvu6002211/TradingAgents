// Same staged engine and evidence store as the isolated 8795 Desk. No model has a write tool.
import { Engine } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/engine/engine.js';
import { ToolRegistry } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/tools/index.js';
import { DeskReports, deskResearch } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/forex/desk-research.js';
import { createForexCatalog, FOREX_AGENT_NAMES } from '../.forex-desk/deepseek-live-build/forex/catalog.js';
import { createMt5Tools } from '../.forex-desk/deepseek-live-build/forex/mt5-tools.js';
import { createFxIndicatorTool } from '../.forex-desk/deepseek-live-build/forex/fx-indicators.js';
import { createFxCalendarTool, createFxCotTool } from '../.forex-desk/deepseek-live-build/forex/fx-external-data.js';
import { createLiveAutoDesk } from '../.forex-desk/deepseek-live-build/forex/auto-entry.js';
import { readDecision } from '../.forex-desk/deepseek-live-build/forex/entry-contract.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { writeFileSync, unlinkSync } from 'node:fs';

const market = new Set(['mt5_get_market_snapshot','mt5_get_market_context','mt5_get_closed_candles',
  'mt5_get_tick','mt5_calculate_position_size']);

export function fullDesk({client, controller, audit, submit, submitLimit, ...deps}) {
  const analyze = deskAnalyzer(client, deps.symbols, deps.limitOrders === true);
  return createLiveAutoDesk({...deps, analyze,
    verifiedAnalysisClock: true,
    allowDataRecovery: () => !controller.snapshot().emergencyStop,
  }, controller, audit, submit, submitLimit);
}

// The staged engine separates text blocks with a blank line. Only repair a split
// label on an otherwise complete HOLD; never stitch JSON, approvals or directions.
function recoverSplitHold(answer, symbol) {
  const split = /^([A-Z_]+)\r?\n\r?\n([A-Z_]+):([ \t]*\{[^\r\n]*\})$/.exec(answer);
  if (!split || split[1] + split[2] !== 'FINAL_DECISION') return answer;
  const candidate = `FINAL_DECISION:${split[3]}`;
  return readDecision(candidate, symbol, 'FINAL_DECISION')?.decision === 'HOLD' ? candidate : answer;
}

export function deskAnalyzer(client, symbols, limits = false) {
  return async function analyze(prompt, signal, progress, tools, review) {
    const symbol = review?.symbol ?? /^Read-only Forex desk run for ([A-Za-z0-9]+)\./.exec(prompt)?.[1];
    if (!symbol || !symbols.includes(symbol) || !tools) throw new Error('Invalid Desk symbol');
    const source = { async callTool(name, args, abort, run, id) {
      if (!market.has(name) || args.symbol !== symbol) throw new Error('Unavailable market tool');
      let raw;
      try { raw = await tools.callTool(name, args, abort, run, id); }
      catch { throw new Error('Market data unavailable'); }
      if (name === 'mt5_calculate_position_size') {
        const approved = raw?.approved === true && raw.decision === 'RISK_APPROVED';
        return {decision: approved ? 'RISK_APPROVED' : 'HOLD', approved};
      }
      if (name !== 'mt5_get_market_snapshot') return raw;
      const { source, as_of_utc, analysis_allowed, tick, timeframes } = raw;
      if (raw.symbol !== symbol) throw new Error('Wrong snapshot symbol');
      return {symbol, source, as_of_utc, analysis_allowed, tick,
        timeframes: Object.fromEntries(Object.entries(timeframes).map(([tf, frame]) =>
          [tf, {...frame, rows:frame.rows?.slice(-24)}]))};
    }};
    const compact = {callTool(name,args,...rest) {
      if (name === 'mt5_get_closed_candles') args = {...args, count:Math.min(48,args.count ?? 48)};
      return source.callTool(name,args,...rest);
    }};
    const registry = [...createMt5Tools(compact).filter(t => market.has(t.name)),createFxIndicatorTool(source),
      createFxCalendarTool(),createFxCotTool()];
    const agents = createForexCatalog({agents:[],skills:[],notices:[]}).agents.map(a => ({
      ...a, model:client.model, tools:a.tools.filter(name => registry.some(t => t.name === name)),
    }));
    if (limits && !review) {
      const {limitInstructions} = await import('../.forex-desk/deepseek-live-build/forex/entry-contract.js');
      for (const agent of agents) if (['fx-trader-agent','fx-risk-challenger'].includes(agent.name)) {
        agent.prompt += ' ' + limitInstructions;
      }
    }
    if (review) {
      for (const agent of agents) {
        agent.tools = agent.tools.filter(name => name !== 'mt5_calculate_position_size');
        if (agent.name === 'fx-trader-agent' || agent.name === 'fx-risk-challenger') {
          agent.prompt = review.role(agent.name);
        }
      }
    }
    const reports = new DeskReports();
    const engine = new Engine({client,agents,registry:new ToolRegistry(registry),version:'deepseek-8795',
      main:{name:'main',system:review?.main ?? 'Synthesize the eight reports. Follow the FINAL_DECISION contract exactly. Never place orders.',
        tools:['mt5_get_market_snapshot'],caps:{steps:30},researchPlan:deskResearch(symbol,reports)}});
    const turn = engine.ask(prompt,{signal});
    const runs = new Map();
    let traderReport, challenger;
    for await (const envelope of turn.events) {
      reports.observe(envelope);
      const {event,run} = envelope;
      if (event.type === 'agent.started' && run) runs.set(run,event.agent);
      if (event.type !== 'agent.completed' || !run) continue;
      if (runs.get(run) === 'fx-trader-agent') traderReport = event.report;
      if (runs.get(run) === 'fx-risk-challenger' && traderReport) challenger = {run,report:event.report};
      progress?.(reports.summary().agents);
    }
    const outcome = await turn.outcome;
    const {agents:completed, diagnostics} = reports.summary();
    const status = diagnostics.length || completed.length !== FOREX_AGENT_NAMES.length ? 'failed' : outcome.status;
    const answer = !review && status === 'completed' ? recoverSplitHold(outcome.answer, symbol) : outcome.answer;
    return {agents:completed, traderReport, challenger, usage:outcome.usage, answer, status};
  };

}

// A durable interlock survives a crash between permission and broker acknowledgement.
// A timeout/EOF after COMMIT is NOT grounds to retry, even after restarting Node.
export function livePort(lock, report, launch = spawn, journal) {
  return async (order, authorized, plan) => {
    const managing = Object.hasOwn(order, 'action');
    if (Object.hasOwn(order, 'order_type')) return 'REFUSED';
    if (managing && !journal) return 'REFUSED';
    const mode = managing ? '--live-manage' : journal ? '--live-plan' : '--live-entry';
    if (!authorized()) return 'REFUSED';
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(SystemRoot|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|MT5_(LOGIN|SERVER|TERMINAL_PATH|READONLY_ACCOUNT|ALLOWED_SYMBOLS|COSTS_CURRENCY|ESTIMATED_COSTS_PER_LOT_[A-Z]+|PER_TRADE_RISK_PCT|MAX_TOTAL_RISK_PCT))$/i.test(k)));
    if (process.env.MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC === '250') {
      env.MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC = '250';
    }
    const child = launch(process.env.MT5_PYTHON, ['-u',join('mt5-bridge','live_entry.py'),mode],
      {windowsHide:true,stdio:['pipe','pipe','ignore'],env:{...env, MT5_TRADING_ENABLED:'1'}});
    let committed = false;
    const lines = createInterface({input:child.stdout});
    // Subscribe before writing: an immediate READY must not be lost.
    const replies = lines[Symbol.asyncIterator]();
    const timer = setTimeout(() => { lines.close(); child.kill(); }, 20_000);
    child.on('error', () => lines.close());
    child.stdin.on('error', () => lines.close());
    try {
      child.stdin.write(JSON.stringify(order)+'\n');
      for await (const line of replies) {
        if (line === 'READY' && !committed) {
          if (!authorized()) return 'REFUSED';
          writeFileSync(lock, JSON.stringify({cycle:order.cycle,symbol:order.symbol}), {flag:'wx',flush:true});
          committed = true;
          child.stdin.end(`COMMIT ${order.cycle}\n`);
        } else if (/^REFUSED [a-z_]+$/.test(line)) {
          report(line);
          if (committed) unlinkSync(lock);
          return 'REFUSED';
        } else if (committed && journal && (managing ? line === `MANAGED ${order.ticket}` : line.startsWith('FILLED '))) {
          journal.confirm(order, managing ? null : JSON.parse(line.slice(7)), plan);
          report(managing ? `MANAGED ${order.action}` : 'CONFIRMED');
          unlinkSync(lock);
          return 'CONFIRMED';
        } else if (committed && !journal && /^CONFIRMED [1-9]\d*$/.test(line)) {
          report(line);
          unlinkSync(lock);
          return 'CONFIRMED';
        } else break;
      }
      if (committed) throw new Error('Verify MT5 before another entry');
      report('REFUSED worker_unavailable');
      return 'REFUSED';
    } finally {
      clearTimeout(timer);
      if (!child.stdin.writableEnded) child.stdin.end();
    }
  };
}
