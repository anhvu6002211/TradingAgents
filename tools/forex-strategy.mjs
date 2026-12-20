// Offline research only. No imports from a launcher or order port.
const dayMs = 86400000;
const minimum = {train:30, test:15, group:15};
const thresholds = [1, 1.5, 2];

// Fixed, mutually exclusive UTC windows, not exchange opening calendars.
export function sessionAt(ms) {
  const h = new Date(ms).getUTCHours();
  if (!Number.isFinite(h)) throw Error('INVALID_TIME');
  return h < 7 ? 'ASIA' : h < 13 ? 'EUROPE' : h < 16 ? 'EUROPE_US' : h < 21 ? 'US' : 'OFF_HOURS';
}

const all = () => true;
const clear = plan => plan.breakout === 'clear';
// Decimal quote subtraction can leave a ratio a few ulps below a boundary.
export const meetsNetR = (ratio, min) => ratio >= min - 1e-10;
const rule = min => plan => clear(plan) && meetsNetR(plan.netR,min);
const enough = (metrics, n) => metrics.count >= n && !metrics.reasons.missingBars && !metrics.reasons.pending;
function improved(before, after) {
  return after.netR > 0 && after.netR > before.netR && after.meanR > before.meanR &&
    after.maxDrawdownR <= before.maxDrawdownR;
}

function assess(train, test, simulate) {
  const baseline = simulate(train, all);
  const clearOnly = simulate(train, clear);
  const candidates = thresholds.map(minNetR => ({minNetR, ...simulate(train, rule(minNetR))}));
  const ready = enough(baseline, minimum.train) && enough(clearOnly, minimum.train) &&
    candidates.some(c => enough(c, minimum.train));
  // Fixed tie break: prefer the lower threshold. Never tune on test returns.
  const best = ready ? candidates.filter(c => enough(c, minimum.train) && improved(baseline,c) && improved(clearOnly,c))
    .sort((a,b) => b.netR-a.netR || a.minNetR-b.minNetR)[0] : undefined;
  const testBaseline = simulate(test, all);
  const testClear = simulate(test, clear);
  const selected = best ? simulate(test, rule(best.minNetR)) : null;
  const status = !ready ? 'INSUFFICIENT_TRAIN' : !best ? 'NO_TRAIN_IMPROVEMENT'
    : ![testBaseline,testClear,selected].every(m => enough(m,minimum.test)) ? 'INSUFFICIENT_TEST'
    : improved(testBaseline,selected) && improved(testClear,selected) ? 'REVIEW_ONLY' : 'NOT_CONFIRMED';
  return {status, scoreStudy:learnScore(train,test,simulate,baseline,testBaseline),
    train:{baseline,clearOnly,candidates}, frozenMinNetR:best?.minNetR ?? null,
    test:{baseline:testBaseline,clearOnly:testClear,selected}};
}

// Learn one score floor per symbol, not per model. Keep the same chronological
// purge, one-position replay and minimum sample sizes as the R/R assessment.
function learnScore(train, test, simulate, baseline, holdout) {
  const floor = n => p => p.score != null && p.score.total >= n;
  const candidates = [50,75].map(minScore => ({minScore,...simulate(train,floor(minScore))}));
  const eligible = candidates.filter(c => enough(c,minimum.train));
  const ready = enough(baseline,minimum.train) && eligible.length > 0;
  const best = ready && eligible.filter(c => improved(baseline,c))
    .sort((a,b) => b.netR-a.netR || a.minScore-b.minScore)[0];
  const selected = best ? simulate(test,floor(best.minScore)) : null;
  const status = !ready ? 'INSUFFICIENT_TRAIN' : !best ? 'NO_TRAIN_IMPROVEMENT'
    : ![holdout,selected].every(m => enough(m,minimum.test)) ? 'INSUFFICIENT_TEST'
    : improved(holdout,selected) ? 'REVIEW_ONLY' : 'NOT_CONFIRMED';
  return {status, candidates, frozenMinScore:best ? best.minScore : null, selected};
}

function diagnostics(plans, simulate) {
  const baseline = simulate(plans, all, true);
  const groups = {}, highLossRegimes = [];
  for (const [label, metrics] of Object.entries(baseline.groups)) {
    if (!/^(side|session|H4|H1|M15):/.test(label)) continue;
    const lossRate = metrics.losses / metrics.count;
    groups[label] = {...metrics,lossRate};
    if (/^(H4|H1|M15):/.test(label) && !label.endsWith(':UNAVAILABLE') && metrics.count >= minimum.group &&
        lossRate >= 0.6 && metrics.meanR < 0) highLossRegimes.push(label);
  }
  return {groups,highLossRegimes};
}

export function strategyReport(plans, {simulate, splitAt, cutoff, latestClose}) {
  // A mixed-model tie has no unambiguous single-position baseline. Exclude
  // the entire opportunity before splitting, even if one outcome is missing.
  const counts = new Map();
  const slot = p => p.p.symbol + ':' + p.at;
  for (const p of plans) counts.set(slot(p), (counts.get(slot(p)) ?? 0) + 1);
  const originalCount = plans.length;
  plans = plans.filter(p => counts.get(slot(p)) === 1)
    .sort((a,b) => a.at-b.at || (a.p.symbol < b.p.symbol ? -1 : a.p.symbol > b.p.symbol ? 1 : 0));
  const excludedTies = originalCount - plans.length;
  // A fixed split is preferable. The automatic split uses dates only, never outcomes.
  const days = [...new Set(plans.map(p=>Math.floor(p.at/dayMs)))];
  const auto = splitAt === undefined;
  if (auto && days.length >= 2) splitAt = days[Math.max(1, Math.floor(days.length*0.7))] * dayMs;
  if (splitAt !== undefined && (!Number.isSafeInteger(splitAt) || splitAt <= 0 || splitAt >= cutoff || splitAt % 900000))
    throw Error('INVALID_SPLIT');
  const policy = {scope:'OFFLINE_REVIEW_ONLY', excludedTies, minimum:{...minimum}, thresholds:[...thresholds],
    splitSource:auto ? 'SIGNAL_DAYS_70_PERCENT' : 'FIXED',splitUtc:splitAt === undefined ? null : new Date(splitAt).toISOString()};
  if (splitAt === undefined) return {...policy,status:'INSUFFICIENT_DAYS',bySymbol:{}};
  const train = [], test = [];
  let purged = 0, immature = 0;
  for (const plan of plans) {
    // Exclude the full possible holding window even if the actual trade closed early.
    if (plan.at < splitAt) {
      if (latestClose(plan) <= splitAt) train.push(plan);
      else purged++;
    } else if (latestClose(plan) <= cutoff) test.push(plan);
    else immature++;
  }
  const bySymbol = new Map();
  for (const plan of plans) {
    if (!bySymbol.has(plan.p.symbol)) bySymbol.set(plan.p.symbol,{train:[],test:[]});
  }
  for (const plan of train) bySymbol.get(plan.p.symbol).train.push(plan);
  for (const plan of test) bySymbol.get(plan.p.symbol).test.push(plan);
  return {...policy,trainCount:train.length,testCount:test.length,purged,immature,
    diagnostics:{train:diagnostics(train,simulate),test:diagnostics(test,simulate)},
    bySymbol:Object.fromEntries([...bySymbol].map(([symbol, rows])=>[symbol,assess(rows.train,rows.test,simulate)]))};
}
