// Offline counterfactual replay. No desk entry point, model, broker, network or order port.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { limitMinutes, readDecision } from '../dist/forex/entry-contract.js';
import { estimatedNetR } from '../dist/forex/signal-quality.js';
import { prepareRecord, projectSignals } from './forex-records.mjs';
import { summarize } from './forex-backtest-metrics.mjs';
import { compareModels } from './forex-backtest-models.mjs';
import { meetsNetR, sessionAt, strategyReport } from './forex-strategy.mjs';

const validators = {readDecision, estimatedNetR};
export const prepare = (s, cutoff) => prepareRecord(s, cutoff, validators);
export const collectSignals = (events, cutoff) => projectSignals(events, cutoff, validators);

const M15 = 900_000;
const symbol = z.string().regex(/^[A-Za-z0-9._#-]{3,32}$/);
const utc = z.iso.datetime();
const price = z.number().positive();
const candle = z.object({ symbol, time_utc: utc, open: price, high: price, low: price, close: price });
function indexBars(bars, cutoff) {
  const index = new Map();
  for (const raw of bars) {
    const parsed = candle.safeParse(raw);
    if (!parsed.success) throw Error('INVALID_BAR');
    const b = parsed.data;
    const t = Date.parse(b.time_utc);
    if (!(t > 0) || t % M15 || t + M15 > cutoff || b.low > Math.min(b.open, b.close) || b.high < Math.max(b.open, b.close))
      throw Error('INVALID_BAR');
    if (!index.has(b.symbol)) index.set(b.symbol, new Map());
    const series = index.get(b.symbol);
    if (series.has(t)) throw Error('DUPLICATE_BAR');
    series.set(t, b);
  }
  return index;
}

// Simulate activation at the next full M15 open, not the earlier portion of the signal bar.
function outcome(plan, series, horizon, cutoff) {
  const { at, start, p, sign, target, cost } = plan;
  const limit = p.order_type === 'LIMIT';
  const expires = at + limitMinutes * 60_000;
  let entry, held = 0;
  for (let t = start; ; t += M15) {
    // Never use an incomplete candle straddling a LIMIT expiry to infer a fill.
    if (entry === undefined && limit && t + M15 > expires)
      return { reason: cutoff < expires ? 'pending' : 'unfilled', until: expires };
    const bar = series?.get(t);
    if (!bar) {
      // Reserve through the last possible close, including any remaining pending lifetime.
      const latestFill = entry === undefined && limit ? Math.floor(expires / M15) * M15 - M15 : t;
      return { reason: t + M15 > cutoff ? 'pending' : 'missingBars', until: latestFill + (horizon - held) * M15 };
    }
    let intrabarFill = false;
    const adverse = sign > 0 ? bar.low : bar.high;
    const favorable = sign > 0 ? bar.high : bar.low;
    if (entry === undefined) {
      if (limit && sign * (adverse - p.entry) > 0) continue;
      intrabarFill = limit && sign * (bar.open - p.entry) > 0;
      entry = limit ? p.entry : bar.open;
      if (!limit && (sign * (entry - p.stop_loss) <= 0 || sign * (target - entry) <= 0))
        return { reason: 'openOutsidePlan', until: t + M15 };
    }
    held++;
    const stopHit = sign * (adverse - p.stop_loss) <= 0;
    const tpHit = sign * (favorable - target) >= 0;
    // A gap at open has known priority. Otherwise charge SL first on an ambiguous bar.
    let exit, reason;
    if (!intrabarFill && sign * (bar.open - target) >= 0) {
      exit = target; reason = 'target';
    } else if (stopHit) {
      exit = sign * (bar.open - p.stop_loss) < 0 ? bar.open : p.stop_loss;
      reason = tpHit ? 'ambiguousStop' : 'stop';
    } else if (tpHit && (!intrabarFill || sign * (bar.close - target) >= 0)) {
      exit = target; reason = 'target';
    } else if (held === horizon) {
      exit = bar.close; reason = 'timeout';
    } else continue;
    const r = (sign * (exit - entry) - cost) / (sign * (entry - p.stop_loss) + cost);
    if (!Number.isFinite(r)) throw Error('INVALID_RETURN');
    return { reason, r, until: t + M15 };
  }
}

// Independent outcomes describe hypotheses, not executions. Overlapping signals never
// contribute to portfolio P&L, but remain visible for a separate opportunity review.
// V1 is a descriptive rubric, not a probability or a filter. Only validated
// proposal-time fields enter it, before any outcome or portfolio selection exists.
function scoreSignal({sign, netR, regimes, quality: {breaks}, breakout}) {
  if (regimes.M15 === 'UNAVAILABLE' || [breaks.H1, breaks.M15].includes('UNAVAILABLE')) return null;
  const direction = sign > 0 ? 'TRENDING_UP' : 'TRENDING_DOWN';
  const trend = (regimes.H4 === direction ? 15 : 0) + (regimes.H1 === direction ? 15 : 0)
    + (regimes.M15 === direction ? 10 : 0);
  const reward = meetsNetR(netR,2) ? 40 : meetsNetR(netR,1.5) ? 30 : meetsNetR(netR,1) ? 20 : 0;
  const points = pattern => pattern === (sign > 0 ? 'UP' : 'DOWN') ? 10 : pattern === 'NONE' ? 5 : 0;
  const confirmation = breakout === 'rejected' ? 0 : points(breaks.H1) + points(breaks.M15);
  return {version:1, total:reward + trend + confirmation, reward, trend, confirmation};
}

function learningReport(plans) {
  const groups = new Map(), observations = [];
  let busyUntil = 0;
  for (const plan of plans) {
    const { reason, r, until } = plan.result;
    const selection = plan.at < busyUntil ? 'overlap' : 'selected';
    if (selection === 'selected') busyUntil = until;
    const classification = r === undefined
      ? (reason === 'unfilled' || reason === 'openOutsidePlan' ? 'missed' : 'unknown')
      : r > 0 ? 'win' : r < 0 ? 'loss' : 'flat';
    const { symbol, decision, order_type } = plan.p;
    const row = { symbol, at:new Date(plan.at).toISOString(), cycle_id:plan.cycle,
      decision, order_type, selection, reason, classification, r:r ?? null,
      resolvedAt:classification === 'unknown' ? null : new Date(until).toISOString(),
      score:plan.score, plannedNetR:plan.netR, breakout:plan.breakout, regimes:plan.regimes, breaks:plan.quality.breaks };
    observations.push(row);
    if (!groups.has(symbol)) groups.set(symbol, []);
    groups.get(symbol).push(row);
  }
  const bySymbol = Object.fromEntries([...groups].map(([key, rows]) => {
    const scored = rows.filter(row => row.r !== null).sort((a,b) => a.resolvedAt.localeCompare(b.resolvedAt));
    const count = field => rows.filter(row => row.classification === field).length;
    return [key, { ...summarize(scored.map(row=>row.r)), missed:count('missed'), unknown:count('unknown'),
      overlap:rows.filter(row=>row.selection === 'overlap').length }];
  }));
  return { scope:'INDEPENDENT_SIGNALS_INCLUDING_OVERLAP', bySymbol, observations };
}

function simulate(plans, accept, breakdown = false) {
  let busyUntil = 0, filtered = 0, overlap = 0;
  const reasons = {}, returns = [], groups = new Map();
  for (const plan of plans) {
    if (!accept(plan)) { filtered++; continue; }
    if (plan.at < busyUntil) { overlap++; continue; }
    const result = plan.result;
    busyUntil = result.until;
    reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
    if (result.r === undefined) continue;
    returns.push(result.r);
    if (breakdown) {
      for (const label of [`side:${plan.p.decision}`, `session:${sessionAt(plan.at)}`,
        `breakout:${plan.breakout}`, `order:${plan.p.order_type}`,
        ...Object.entries(plan.regimes).map(([tf, regime]) => `${tf}:${regime}`)]) {
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(result.r);
      }
    }
  }
  return { filtered, overlap, reasons, ...summarize(returns), ...(breakdown ? {
    groups: Object.fromEntries([...groups].map(([key, values]) => [key, summarize(values)])),
  } : {}) };
}

export function backtest(signals, bars, { horizon = 16, cutoff = Date.now(), splitAt, modelLabels = [] } = {}) {
  if (!Number.isSafeInteger(horizon) || horizon < 1 || horizon > 960 || !Number.isSafeInteger(cutoff) || cutoff <= 0)
    throw Error('INVALID_PARAMETERS');
  const index = indexBars(bars, cutoff);
  const skipped = {}, plans = [], seen = new Set();
  for (const event of signals) {
    const s = event?.type === 'signal' ? event.signal : event;
    let plan = prepare(s, cutoff);
    const cycle = typeof plan === 'string' ? null : z.uuid().safeParse(s.cycle_id).data?.toLowerCase() ?? null;
    if (typeof plan !== 'string') {
      const id = JSON.stringify([s.symbol, cycle ?? s.cycle_id]);
      if (seen.has(id)) plan = 'duplicate';
      else seen.add(id);
    }
    if (typeof plan === 'string') skipped[plan] = (skipped[plan] ?? 0) + 1;
    else plans.push({ ...plan, score:scoreSignal(plan), cycle });
  }
  plans.sort((a,b) => a.at - b.at);
  // Score once. Filters still see only the frozen proposal-time evidence.
  for (const plan of plans) plan.result = outcome(plan, index.get(plan.p.symbol), horizon, cutoff);
  const run = (accept, breakdown) => simulate(plans, accept, breakdown);
  const learning = learningReport(plans);
  learning.comparison = compareModels(learning.observations, modelLabels);
  return { scope: 'OFFLINE_SIGNAL_REPLAY_NOT_EXECUTIONS', horizon, eligible: plans.length, skipped,
    learning,
    strategy: strategyReport(plans, {simulate, splitAt, cutoff, latestClose(plan) {
      const lastEntry = plan.p.order_type === 'LIMIT'
        ? Math.floor((plan.at + limitMinutes * 60000) / M15) * M15 - M15 : plan.start;
      return Math.max(lastEntry + horizon * M15,
        plan.p.order_type === 'LIMIT' ? plan.at + limitMinutes * 60000 : 0);
    }}),
    baseline: run(() => true, true), clearBreakout: run(p => p.breakout === 'clear'),
    aligned: run(p => p.aligned), thresholds: [1, 1.5, 2].map(minNetR => ({ minNetR,
      ...run(p => p.breakout === 'clear' && meetsNetR(p.netR,minNetR)) })) };
}

async function jsonl(path) {
  const rows = [];
  for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
    if (line.trim()) rows.push(JSON.parse(line.trim()));
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , signals, bars, horizon = '16', split] = process.argv;
  try {
    if (!signals || !bars || process.argv.length > 6) throw Error();
    const splitAt = split === undefined ? undefined : Date.parse(utc.parse(split));
    const report = backtest(await jsonl(signals), await jsonl(bars), { horizon: Number(horizon), splitAt });
    console.log(JSON.stringify(report, null, 2));
    if (!report.baseline.count) process.exitCode = 2;
  } catch {
    console.error('Invalid input. Usage: node tools/forex-backtest.mjs signals.jsonl closed-m15.jsonl [horizon] [split-utc]');
    process.exitCode = 1;
  }
}
