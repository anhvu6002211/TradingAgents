/** Rehearsal only. No launcher, credentials, network transport or broker submission. */
import { Engine } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/engine/engine.js';
import { ToolRegistry } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/tools/index.js';
import { DeskReports, deskResearch } from '../.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/forex/desk-research.js';
import { createForexCatalog } from '../.forex-desk/auto-entry-offline-build/forex/catalog.js';
import { createMt5Tools } from '../.forex-desk/auto-entry-offline-build/forex/mt5-tools.js';
import { createPaperAutoDesk } from '../.forex-desk/auto-entry-offline-build/forex/auto-entry.js';

// Keep the isolated schedule, but use the strict proposal ID and run-bound sizing contract.
// A replay client supplies recorded or synthetic replies. Never replay a signal as an order.
export function createDeepSeekRehearsal({ client, controller, audit, ...deps }) {
  if (client?.model !== 'offline' || typeof client.stream !== 'function') throw new Error('Offline client required');
  return createPaperAutoDesk({ ...deps, async analyze(prompt, signal, progress, tools) {
    const symbol = /^Read-only Forex desk run for ([A-Za-z0-9]+)\./.exec(prompt)?.[1];
    if (!symbol || !deps.symbols.includes(symbol) || !tools) throw new Error('Unknown rehearsal symbol');
    const modelTools = createMt5Tools({ async callTool(name, args, abort, run, id) {
      if (args.symbol !== symbol) throw new Error('Wrong symbol');
      const raw = await tools.callTool(name, args, abort, run, id);
      if (name === 'mt5_calculate_position_size') {
        const approved = raw?.approved === true && raw.decision === 'RISK_APPROVED';
        return { decision: approved ? 'RISK_APPROVED' : 'HOLD', approved };
      }
      if (name !== 'mt5_get_market_snapshot') throw new Error('Unsupported rehearsal read');
      const { source, as_of_utc, analysis_allowed, tick, timeframes } = raw;
      if (raw.symbol !== symbol) throw new Error('Wrong snapshot symbol');
      return { symbol, source, as_of_utc, analysis_allowed, tick, timeframes };
    }}).filter(t => ['mt5_get_market_snapshot', 'mt5_calculate_position_size'].includes(t.name));
    const agents = createForexCatalog({agents:[],skills:[],notices:[]}).agents.map(a => ({
      ...a, tools: a.tools.filter(n => modelTools.some(t => t.name === n)),
    }));
    const reports = new DeskReports();
    const engine = new Engine({ client, agents, registry: new ToolRegistry(modelTools), version: 'offline',
      main: { name: 'main', system: 'Synthesize the eight reports. Never place orders.',
        tools: ['mt5_get_market_snapshot'], caps: { steps: 30 }, researchPlan: deskResearch(symbol, reports) } });
    const turn = engine.ask(prompt, { signal });
    const runs = new Map();
    let traderReport, challenger;
    for await (const envelope of turn.events) {
      reports.observe(envelope);
      const { event, run } = envelope;
      if (event.type === 'agent.started' && run) runs.set(run, event.agent);
      if (event.type !== 'agent.completed' || !run) continue;
      if (runs.get(run) === 'fx-trader-agent') traderReport = event.report;
      if (runs.get(run) === 'fx-risk-challenger' && traderReport) challenger = { run, report: event.report };
      progress?.(reports.summary().agents);
    }
    const { status, usage, answer } = await turn.outcome;
    return { ...reports.summary(), traderReport, challenger, status, usage, answer };
  }}, controller, 'VNC', audit);
}
