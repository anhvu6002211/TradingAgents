// Shared data-only projection. Both launchers supply validators from their own build.
import { z } from 'zod';
import { tradingSymbols } from './deepseek-profile.mjs';

const M15 = 900_000;
const symbol = z.string().regex(/^[A-Za-z0-9._#-]{3,32}$/);
const utc = z.iso.datetime();
const state = z.enum(['TRENDING_UP','TRENDING_DOWN','RANGING','VOLATILE','UNCLEAR']);
const pattern = z.enum(['UP','DOWN','FAILED_UP','FAILED_DOWN','WHIPSAW','NONE','UNAVAILABLE']);
const evidence = z.object({
  regimes: z.object({ H4: state, H1: state, M15: state.or(z.literal('UNAVAILABLE')) }),
  breaks: z.object({ H1: pattern, M15: pattern }),
  asOf: z.object({ H4: utc, H1: utc, M15: utc }),
});

// A frozen plan is selected from signal-time evidence only. Future bars are unavailable here.
export function prepareRecord(s, cutoff, {readDecision, estimatedNetR}) {
  if (s?.final === 'HOLD') return 'hold';
  if (!['BUY','SELL'].includes(s?.final) || !symbol.safeParse(s.symbol).success || !utc.safeParse(s.at).success ||
      typeof s.cycle_id !== 'string' || !s.cycle_id.trim() || !s.ai) return 'invalidSignal';
  if (!s.ai.order_type) return 'missingOrderType';
  // Replay uses integer milliseconds. Never merge distinct sub-ms observations.
  if (/\.\d{3}\d*[1-9]\d*Z$/.test(s.at)) return 'unsupportedTimePrecision';
  const at = Date.parse(s.at);
  const p = readDecision(`FINAL_DECISION: ${JSON.stringify(s.ai)}`, s.symbol, 'FINAL_DECISION');
  if (!(at > 0 && at <= cutoff) || !p || p.decision !== s.final || p.status !== 'READY_TO_EXECUTE' ||
      p.proposal_id !== s.proposal_id || s.displayStatus !== s.final) return 'invalidSignal';
  if (p.trigger?.kind !== 'IMMEDIATE' && (!p.trigger || Date.parse(p.trigger.close_utc) > at))
    return 'invalidEvidenceTime';
  const risk = s.riskEngine;
  const netR = estimatedNetR(p, risk, at);
  if (netR === null) return 'missingCostProof';
  const q = evidence.safeParse(s.quality).data;
  if (!q) return 'missingQuality';
  for (const [tf, period] of [['H4', 16*M15], ['H1', 4*M15], ['M15', M15]]) {
    const time = Date.parse(q.asOf[tf]);
    if (time % Math.min(period, 4*M15) || time > at || at - time > period + 210_000) return 'invalidEvidenceTime';
  }
  const sign = p.decision === 'BUY' ? 1 : -1;
  const target = p.take_profit.reduce((a,b) => sign * (a-b) < 0 ? a : b);
  const buffer = Math.abs(risk.stressed_stop_price - p.stop_loss);
  const fee = risk.config.costs_per_lot / risk.loss_per_lot * Math.abs(p.entry - risk.stressed_stop_price);
  if (!Number.isFinite(fee + buffer)) return 'missingCostProof';
  const patterns = Object.values(q.breaks);
  const trap = patterns.some(b => b === 'WHIPSAW' || b === (sign > 0 ? 'FAILED_UP' : 'FAILED_DOWN'));
  const breakout = trap ? 'rejected' : patterns.includes('UNAVAILABLE') ? 'unknown' : 'clear';
  return { at, start: Math.ceil(at / M15) * M15, p, sign, target, cost: buffer + fee, netR, breakout,
    quality: q, regimes: q.regimes, aligned: Object.values(q.regimes).every(v => v === (sign > 0 ? 'TRENDING_UP' : 'TRENDING_DOWN')) };
}

// Whitelist the fields needed to re-validate the historical sizing proof. No agent prose,
// account balances, broker identifiers, raw checks, arbitrary config or journal payloads.
export function projectSignals(events, cutoff, validators) {
  const unique = new Map(), skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  for (const event of events) {
    const s = event?.type === 'signal' ? event.signal : event;
    if (event?.mock || s?.mock || event?.synthetic || s?.synthetic) { skip('synthetic'); continue; }
    if (!tradingSymbols.includes(s?.symbol)) { skip('otherSymbol'); continue; }
    const plan = prepareRecord(s, cutoff, validators);
    if (typeof plan === 'string') { skip(plan); continue; }
    const r = s.riskEngine;
    if (!z.uuid().safeParse(s.cycle_id).success || !/^[A-Z]{3,8}$/.test(r.account_currency)) {
      skip('invalidMetadata'); continue;
    }
    const clean = {
      symbol:s.symbol, cycle_id:s.cycle_id.toLowerCase(), proposal_id:s.proposal_id, at:s.at, final:s.final,
      displayStatus:s.displayStatus, ai:plan.p, quality:{...plan.quality, netR:plan.netR},
      riskEngine:{
        symbol:r.symbol, side:r.side, entry_price:r.entry_price, stop_loss_price:r.stop_loss_price,
        decision:r.decision, approved:r.approved, volume:r.volume, as_of_utc:r.as_of_utc,
        checks:r.checks.map(({passed})=>({passed})), reasons:[],
        tick:{fresh:r.tick.fresh,time_utc:r.tick.time_utc,age_seconds:r.tick.age_seconds},
        loss_per_lot:r.loss_per_lot, stressed_stop_price:r.stressed_stop_price, buffer_points:r.buffer_points,
        stop_distance_points:r.stop_distance_points, account_currency:r.account_currency,
        config:{costs_per_lot:r.config.costs_per_lot, costs_currency:r.account_currency},
      },
    };
    const key = `${s.symbol}:${clean.cycle_id}`;
    if (unique.has(key)) {
      if (JSON.stringify(unique.get(key)) !== JSON.stringify(clean)) throw Error('CONFLICTING_SIGNAL');
      skip('duplicate');
    } else unique.set(key,clean);
  }
  return {signals:[...unique.values()].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)), skipped};
}
