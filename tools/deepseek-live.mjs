// Same staged engine and evidence store as the isolated 8795 Desk. No model has a write tool.
import { z } from 'zod';
import { Engine } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/engine/engine.js';
import { ToolRegistry } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/tools/index.js';
import { DeskReports, deskResearch } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/forex/desk-research.js';
import * as catalog from '../.forex-desk/deepseek-live-build/forex/catalog.js';
import { readExposure, gapSamples } from './desk-hold.mjs';
import { DeskReview } from '../.forex-desk/deepseek-live-build/forex/desk-review.js';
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

export function fullDesk({client, controller, audit, submit, submitLimit, exposureReader, ...deps}) {
  const entry = deskAnalyzer(client, deps.symbols, deps.limitOrders === true, exposureReader);
  // Keep the position/LIMIT management argument separate from entry observations.
  const analyze = (prompt,signal,progress,tools,prior) => entry(prompt,signal,progress,tools,undefined,prior);
  return createLiveAutoDesk({...deps, analyze,
    trackOpportunities: symbol => typeof exposureReader === 'function' && readExposure(exposureReader,symbol) === 'FLAT',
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

// Only fixed codes leave the adapter, never model text, requests or errors.
function failureCode(outcome, reports, team, specialistError) {
  if (reports.blocked) return 'SNAPSHOT';
  if (team.agents.length !== 8) return specialistError ?? 'REPORT_MISSING';
  if (!team.valid || reports.summary().diagnostics.length) return 'REVIEW_INVALID';
  if (outcome.status === 'cancelled') return 'CANCELLED';
  if (outcome.status === 'capped') return 'MAIN_CAP';
  switch (outcome.error?.kind) {
    case 'auth': return 'MODEL_DENIED';
    case 'rate_limited': return 'RATE_LIMIT';
    case 'context': return 'MAIN_CONTEXT';
    case 'provider': return 'MAIN_PROVIDER';
    case 'content_filter': return 'MAIN_FILTER';
    case 'no_report': return 'REPORT_MISSING';
    default: return 'MAIN_FAILED';
  }
}

export function deskAnalyzer(sourceClient, symbols, limits = false, exposureReader) {
  return async function analyze(prompt, signal, progress, tools, review, prior) {
    const client = typeof sourceClient === 'function' ? sourceClient() : sourceClient;
    const symbol = review?.symbol ?? /^Read-only Forex desk run for ([A-Za-z0-9]+)\./.exec(prompt)?.[1];
    if (!symbol || !symbols.includes(symbol) || !tools) throw new Error('Invalid Desk symbol');
    const diagnostic = !review && catalog.holdDiagnosticsVersion === 32 && typeof exposureReader === 'function';
    const exposure = diagnostic ? readExposure(exposureReader,symbol) : undefined;
    const explain = diagnostic && catalog.entryDiagnosticsVersion === 332;
    const entryTrials = [];
    let gaps;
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
      if (diagnostic && !gaps) gaps = gapSamples(raw);
      // Only the executable distance and point size are public. Never pass the specs object.
      const cap = raw.limits_points?.max_entry_deviation, point = raw.specs?.point;
      const bounds = explain && analysis_allowed === true && tick?.fresh === true &&
        Number.isFinite(cap) && cap > 0 && Number.isFinite(point) && point > 0 && Number.isFinite(cap * point)
        ? {entry_bounds:{point,market_max_points:cap,limit_max_points:cap}} : {};
      return {symbol, source, as_of_utc, analysis_allowed, tick, ...bounds,
        timeframes: Object.fromEntries(Object.entries(timeframes).map(([tf, frame]) =>
          [tf, {...frame, rows:frame.rows?.slice(-24)}]))};
    }};
    const compact = {callTool(name,args,...rest) {
      if (name === 'mt5_get_closed_candles') args = {...args, count:Math.min(48,args.count ?? 48)};
      return source.callTool(name,args,...rest);
    }};
    const registry = [...createMt5Tools(compact).filter(t => market.has(t.name)),createFxIndicatorTool(source),
      createFxCalendarTool(),createFxCotTool()];
    if (diagnostic) {
      for (const tool of registry) {
        if (tool.name === 'mt5_get_market_snapshot') tool.description = 'Closed H4/H1/M15 bars, tick and analysis_allowed. HOLD unless valid. Contract and account fields withheld.';
        if (tool.name === 'mt5_calculate_position_size') {
          tool.description = 'Mandatory deterministic sizing check for the exact proposal. Returns approved and decision only. No account, lot or order data. HOLD unless RISK_APPROVED.';
          const run = tool.run;
          if (explain) {
            tool.input = tool.input.extend({order_type:z.enum(['MARKET','LIMIT']).optional()});
            tool.description += ' Label each trial with order_type MARKET or LIMIT; check entry_bounds in the original snapshot before sizing.';
          }
          tool.run = async (input, context) => {
            // Type is diagnostic only. Strip it before calling the original strict sizing tool.
            const {order_type, ...args} = input;
            if (explain) entryTrials.push({proposal:args.proposal_id,side:args.side,entry:args.entry_price,
              stop:args.stop_loss_price,type:order_type ?? null});
            const answer = await run(args, context);
            return {...answer, summary:answer.payload.approved ? 'Sizing verified; not order authorization.' : 'Sizing not verified or rejected; HOLD.'};
          };
        }
      }
      prompt += `\nDesk position state at start: ${exposure}. FLAT means no position for ${symbol} at that poll, not an empty account. Other symbols count toward the portfolio cap. Otherwise HOLD. This is not a sizing approval or trade authorization.`;
    }
    const agents = catalog.createForexCatalog({agents:[],skills:[],notices:[]}, exposure).agents.map(a => ({
      ...a, model:client.model, tools:a.tools.filter(name => registry.some(t => t.name === name)),
    }));
    if (explain) {
      const rule = 'Before proposing or sizing, read entry_bounds from the current snapshot. Distance points = abs(entry - executable quote) / point (BUY Ask, SELL Bid). Respect market_max_points or limit_max_points for the original type. Missing bounds or excessive distance means HOLD; never move the price or change type to fit. Include order_type in every sizing trial. Only the Risk Engine calculates volume.';
      prompt += '\n' + rule;
      for (const a of agents) if (['fx-trader-agent','fx-risk-challenger'].includes(a.name)) a.prompt += ' '+rule;
    }
    if (diagnostic && prior) {
      const trader = agents.find(a=>a.name==='fx-trader-agent');
      if (trader) trader.prompt += ' ' + prior;
    }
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
    const team = new DeskReview();
    let specialistError;
    for await (const envelope of turn.events) {
      reports.observe(envelope);
      team.observe(envelope);
      const {event, run} = envelope;
      if (run && run !== reports.main && !specialistError) {
        if (event.type === 'agent.capped') specialistError = 'SPECIALIST_CAP';
        if (event.type === 'agent.failed') specialistError = event.error?.kind === 'auth' ? 'MODEL_DENIED'
          : event.error?.kind === 'rate_limited' ? 'RATE_LIMIT' : 'SPECIALIST_FAILED';
      }
      if (event.type === 'agent.completed') progress?.(team.summary().agents);
    }
    const outcome = await turn.outcome;
    const summary = team.summary();
    const {valid, ...evidence} = summary;
    if (!review && team.diagnostics) evidence.agentDiagnostics = team.diagnostics();
    const status = reports.summary().diagnostics.length || !valid ? 'failed' : outcome.status;
    if (status !== 'completed') evidence.failureCode = failureCode(outcome, reports, summary, specialistError);
    const answer = !review && status === 'completed' ? recoverSplitHold(outcome.answer, symbol) : outcome.answer;
    return {...evidence, usage:outcome.usage, answer, status, ...(explain ? {entryTrials} : {}),
      ...(diagnostic ? {exposure, exposureAfter:readExposure(exposureReader,symbol), gapSamples:gaps} : {})};
  };

}

// A durable interlock survives a crash between permission and broker acknowledgement.
// A timeout/EOF after COMMIT is NOT grounds to retry, even after restarting Node.
import {pinWorker} from './desk-scanner.mjs';
export function livePort(lock, report, launch = spawn, journal) {
  return async (order, authorized, plan) => {
    const managing = Object.hasOwn(order, 'action');
    if (Object.hasOwn(order, 'order_type')) return 'REFUSED';
    if (managing && !journal) return 'REFUSED';
    const noFixedTp = !managing && order.take_profit === null;
    if (noFixedTp && (!journal || !Array.isArray(plan?.targets) || plan.targets.length !== 0)) return 'REFUSED';
    const mode = managing ? '--live-manage' : journal ? '--live-plan' : '--live-entry';
    if (!authorized()) return 'REFUSED';
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(SystemRoot|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|MT5_(LOGIN|SERVER|TERMINAL_PATH|READONLY_ACCOUNT|ALLOWED_SYMBOLS|COSTS_CURRENCY|ESTIMATED_COSTS_PER_LOT_[A-Z]+|PER_TRADE_RISK_PCT|MAX_TOTAL_RISK_PCT|DESK_PORTFOLIO))$/i.test(k)));
    if (process.env.MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC === '250') {
      env.MT5_MAX_ENTRY_DEVIATION_USD_BTCUSDC = '250';
    }
    pinWorker(env,order.symbol);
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
      child.stdin.write(JSON.stringify(noFixedTp ? {...order,no_fixed_tp:true} : order)+'\n');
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
        } else if (/^UNCERTAIN( [a-z0-9_]+)?$/.test(line)) {
          // Specific post-fill reason for the audit log; the lock stays.
          report(line);
          break;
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
