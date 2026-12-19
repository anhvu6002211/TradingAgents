export function contextFixture(symbol, now = Date.now()) {
  const as_of_utc = new Date(now).toISOString();
  const frame = (ms) => ({ regime: "RANGING", as_of_utc: new Date(now - (now % ms)).toISOString() });
  return {
    schema_version: 1,
    symbol,
    status: "OK",
    source: "market_analysis",
    as_of_utc,
    expires_utc: new Date(now + 29000).toISOString(),
    quality: {
      closed_candles_only: true,
      volume_type: "broker_tick_volume",
      real_order_flow_available: false,
      gaps: { H4: 0, H1: 0, M15: 0 },
    },
    regime: { H4: frame(14400000), H1: frame(3600000), M15: frame(900000), alignment: "RANGING" },
    m15_profile: { status: "OK", tick_volume_profile: { status: "OK", val: 9, poc: 10, vah: 11 } },
    m15_tick_vwap: 10,
    watchlist: [],
    sessions: { previous_utc_day: { status: "UNAVAILABLE" }, current_utc_day: { status: "UNAVAILABLE" } },
  };
}

export function snapshotFixture(symbol, now = Date.now()) {
  const context = contextFixture(symbol, now);
  const frame = (tf) => ({
    quality: { valid: true, stale: false, last_closed_close_utc: context.regime[tf].as_of_utc },
  });
  return {
    symbol,
    analysis_allowed: true,
    as_of_utc: new Date(now).toISOString(),
    tick: { fresh: true, time_utc: new Date(now).toISOString(), bid: 10, ask: 10.01 },
    timeframes: { H4: frame("H4"), H1: frame("H1"), M15: frame("M15") },
  };
}

export const riskRun = "turn.fx-risk-challenger.8";
export const ready = (symbol, decision = "BUY", entry = 10, stop_loss = 9) => ({
  symbol, decision, entry, stop_loss, take_profit: [], proposal_id: "p1",
  status: "READY_TO_EXECUTE", trigger: { kind: "IMMEDIATE" },
});
export const reportsFor = (p) => ({
  traderReport: `TRADER_PROPOSAL: ${JSON.stringify(p)}`,
  challenger: { run: riskRun, report: `RISK_VERDICT: ${JSON.stringify({ proposal_id: p.proposal_id, verdict: "APPROVED" })}` },
});
export const sizeArgs = (p) => ({
  symbol: p.symbol, side: p.decision.toLowerCase(), entry_price: p.entry, stop_loss_price: p.stop_loss,
});
export const sized = (args, now) => ({
  ...args, decision: "RISK_APPROVED", approved: true, volume: 0.1, reasons: [], checks: [{ passed: true }],
  as_of_utc: new Date(now).toISOString(), tick: { fresh: true, time_utc: new Date(now).toISOString(), age_seconds: 0 },
});
