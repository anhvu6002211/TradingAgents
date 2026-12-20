// One explicit 8795 roster for analysis, entry, LIMIT review and management.
export const tradingSymbols = Object.freeze(['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc','ETHUSDc']);
export function liveAnalysis(maxCallsPerUtcDay) {
  return {symbols:[...tradingSymbols], recoveryWindowMs:180_000,
    gate:{maxCallsPerUtcDay}};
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
export function formatDeskEvent(event) {
  const symbol = event.symbol ?? '';
  switch (event.type) {
    case 'poll': return null;
    case 'signal': {
      const s = event.signal;
      return `${s.symbol} ${s.cycle_id} ${s.displayStatus} ${s.agentsConsulted.length}/8`;
    }
    case 'data-hold': return `data-hold ${symbol} ${[...new Set(event.reasons.map(dataCategory))].join(',')}`;
    case 'recovery': case 'gate-skip': return `${event.type} ${symbol} ${event.reason}`;
    case 'budget-exhausted': return `budget-exhausted ${/token/.test(event.reason) ? 'tokens' : /run limit/.test(event.reason) ? 'runs' : 'cost'}`;
    case 'analysis-started': return `analysis-started ${symbol} ${event.cycle_id} ${event.trigger.startsWith('fresh analysis') ? 'recovery' : 'normal'}`;
    case 'error': {
      const msg = event.message;
      const target = tradingSymbols.find(s=>msg.startsWith(s)) ?? 'desk';
      const reason = msg.startsWith('MT5 poll failed') ? 'MT5_POLL_FAILED' : /API từ chối|\b(401|403)\b/.test(msg) ? 'MODEL_DENIED'
        : /\b429\b|rate limit/i.test(msg) ? 'RATE_LIMIT' : /timeout|timed out/i.test(msg) ? 'TIMEOUT'
        : /abort/i.test(msg) ? 'ABORTED' : /không hoàn thành/.test(msg) ? 'INCOMPLETE' : 'ANALYSIS_FAILED';
      return `error ${target} ${reason}`;
    }
    default: return `${event.type} ${symbol}`;
  }
}
