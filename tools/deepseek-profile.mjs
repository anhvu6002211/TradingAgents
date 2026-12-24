// Keep the full bridge roster for existing positions and pending LIMIT reviews.
export const tradingSymbols = Object.freeze(['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc','ETHUSDc']);
export function liveAnalysis(maxCallsPerUtcDay) {
  // EUR/GBP restored 2026-12-24: they produced 7 of the 11 approved signals
  // in the 13-18/12 journal while XAU produced none. The gate cap is per
  // symbol, so four symbols roughly double AI cost versus the XAU/BTC pair.
  return {symbols:['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'], recoveryWindowMs:180_000,
    gate:{maxCallsPerUtcDay, syncToH1:true}};
}

// Diagnostics go to both the log and the UI. Never copy a broker/API exception or request text.
function dataCategory(reason) {
  const code = /\b(INVALID_TICK|TICK_INVALID|FUTURE_TICK|STALE_TICK|TICK_MISMATCH|FUTURE_AS_OF|INVALID_TIME|INVALID_SPREAD|SPREAD_LIMIT|SPECS_INVALID|UPSTREAM_HOLD|TICK_AFTER_SNAPSHOT|(?:M15|H1|H4)_(?:STALE|INVALID))\b/.exec(reason);
  if (code) return code[1];
  if (/tick is .*old|tick not fresh|quá 30 giây/i.test(reason)) return 'STALE_TICK';
  if (/H1 data stale/.test(reason)) return 'H1_STALE';
  if (/H4\/H1/.test(reason)) return 'FRAME_CHANGED';
  if (/symbol not found|unknown symbol|symbol_select|symbol_info/i.test(reason)) return 'SYMBOL_UNAVAILABLE';
  if (/MT5 unavailable|bridge/i.test(reason)) return 'BRIDGE_UNAVAILABLE';
  if (/analysis interrupted/.test(reason)) return 'INTERRUPTED';
  return 'DATA_UNAVAILABLE';
}
// Throttle only the log sink. Tick age changes on every poll; the underlying
// data hold, diagnostics, journal and recovery logic must still see each event.
export function createDeskEventFormatter(now = Date.now) {
  const stale = new Map();
  return event => {
    const line = formatDeskEvent(event);
    const symbol = event.symbol;
    if (event.type === 'data-ok') stale.delete(symbol);
    if (event.type !== 'data-hold') return line;
    const codes = event.reasons.map(dataCategory);
    if (!codes.length || !codes.every(code => code === 'STALE_TICK' || code === 'H1_STALE')) {
      stale.delete(symbol);
      return line;
    }
    const previous = stale.get(symbol), at = now();
    if (previous?.line === line && at >= previous.at && at - previous.at < 300_000) return null;
    stale.set(symbol, {line, at});
    return line;
  };
}

// Persist a fixed projection only, never raw evidence, account state or model text.
function holdTrace(trace) {
  if (!trace || !Number.isFinite(Date.parse(trace.h1))) return undefined;
  const code = value => typeof value === 'string' && /^(?:[A-Z_]{2,32}|M15_CLOSE_ABOVE|M15_CLOSE_BELOW|M15)$/.test(value) ? value : null;
  return {h1:new Date(trace.h1).toISOString(),stage:code(trace.stage),reason:code(trace.reason),wait:code(trace.wait)};
}
export function formatDeskEvent(event) {
  const symbol = event.symbol ?? '';
  switch (event.type) {
    case 'poll': return null;
    case 'duplicate-suppressed': {
      const trace = holdTrace(event.holdTrace);
      return `${event.type} ${symbol}` + (trace ? ' '+JSON.stringify(trace) : '');
    }
    case 'signal': {
      const s = event.signal;
      const head = `${s.symbol} ${s.cycle_id} ${s.displayStatus} ${s.agentsConsulted.length}/8`;
      if (!s.finalCheck) return head;
      // Only local diagnostic codes and validated price/plan fields. No prompts, account data or raw tool output.
      const summary = c => ({status:c.status, checks:c.reasons.map(r=>/\(([a-z_]+)\)$/.exec(r)?.[1] ?? 'unknown')});
      return head+' '+JSON.stringify({ai:s.ai?.status ?? s.ai?.decision,plan:s.proposal_id,order:s.ai?.order_type,
        side:s.ai?.decision,entry:s.ai?.entry,stop:s.ai?.stop_loss,final:s.final,check:summary(s.finalCheck),
        execution:s.execution,hold:holdTrace(event.holdTrace),recheck:s.entryCheck && summary(s.entryCheck),
        attempts:s.prechecks?.map(c=>({run:c.run,plan:c.proposal,side:c.side,entry:c.entry,stop:c.stop,matches:c.matches,...summary(c)}))});
    }
    case 'data-hold': return `data-hold ${symbol} ${[...new Set(event.reasons.map(dataCategory))].join(',')}`;
    case 'recovery': case 'gate-skip': return `${event.type} ${symbol} ${event.reason}`;
    case 'budget-exhausted': return `budget-exhausted ${/token/.test(event.reason) ? 'tokens' : /run limit/.test(event.reason) ? 'runs' : 'cost'}`;
    case 'analysis-started': return `analysis-started ${symbol} ${event.cycle_id} ${event.trigger.startsWith('fresh analysis') ? 'recovery' : 'normal'}`;
    case 'error': {
      const msg = event.message;
      const target = tradingSymbols.find(s=>msg.startsWith(s)) ?? 'desk';
      if (typeof event.failureCode === 'string' && /^(?:MAIN_(?:PROVIDER|CONTEXT|FILTER|CAP|FAILED)|MODEL_DENIED|RATE_LIMIT|SNAPSHOT|REVIEW_INVALID|CANCELLED|SPECIALIST_(?:FAILED|CAP)|REPORT_MISSING)$/.test(event.failureCode)) {
        return `error ${target} ${event.failureCode}`;
      }
      const reason = msg.startsWith('MT5 poll failed') ? 'MT5_POLL_FAILED' : /API từ chối|\b(401|403)\b/.test(msg) ? 'MODEL_DENIED'
        : /\b429\b|rate limit/i.test(msg) ? 'RATE_LIMIT' : /timeout|timed out/i.test(msg) ? 'TIMEOUT'
        : /abort/i.test(msg) ? 'ABORTED' : /không hoàn thành/.test(msg) ? 'INCOMPLETE' : 'ANALYSIS_FAILED';
      return `error ${target} ${reason}`;
    }
    default: return `${event.type} ${symbol}`;
  }
}
