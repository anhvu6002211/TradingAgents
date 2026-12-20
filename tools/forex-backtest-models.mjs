// Local, explicit attribution only. Never infer a historical model from a running Desk.
import { z } from 'zod';
import { summarize } from './forex-backtest-metrics.mjs';

const counter = z.number().int().nonnegative().optional();
const label = z.strictObject({
  symbol:z.string().regex(/^[A-Za-z0-9._#-]{3,32}$/), cycle_id:z.uuid(),
  model:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:/+-]{0,199}$/),
  elapsedMs:counter, inputTokens:counter, outputTokens:counter,
}).refine(r => (r.inputTokens === undefined) === (r.outputTokens === undefined));
const key = r => r.symbol + ':' + r.cycle_id?.toLowerCase();

function mean(rows, field) {
  let sum = 0, count = 0;
  for (const r of rows) if (r[field] !== undefined) {
    sum += r[field]; count++;
    if (!Number.isSafeInteger(sum)) throw Error('MODEL_COUNTER_OVERFLOW');
  }
  return {count, mean:count ? sum/count : null};
}

// Called after replay. No label, duration or model name can affect the simulated trades.
export function compareModels(observations, labels) {
  const index = new Map(), groups = new Map(), slots = new Map();
  for (const input of labels) {
    const parsed = label.safeParse(input);
    if (!parsed.success) throw Error('INVALID_MODEL_LABEL');
    const id = key(parsed.data);
    if (index.has(id)) throw Error('DUPLICATE_MODEL_LABEL');
    index.set(id,parsed.data);
  }
  let unlabeled = 0;
  for (const row of observations) {
    const meta = index.get(key(row));
    if (!meta) { delete row.model; unlabeled++; continue; }
    index.delete(key(row));
    const {model} = meta;
    row.model = model;
    if (!groups.has(model)) groups.set(model,{rows:[], usage:[], common:[]});
    const group = groups.get(model);
    group.rows.push(row);
    group.usage.push(meta);
    // Same opportunity = same symbol and exact UTC timestamp. Ambiguous repeats
    // from one model disqualify the slot instead of selecting the best outcome.
    const slot = row.symbol + ':' + row.at;
    if (!slots.has(slot)) slots.set(slot,new Map());
    const peers = slots.get(slot);
    peers.set(model,peers.has(model) ? null : row.r);
  }
  if (groups.size > 100) throw Error('TOO_MANY_MODELS');
  let common = 0;
  if (groups.size >= 2) for (const peers of slots.values()) {
    if (peers.size !== groups.size || [...peers.values()].includes(null)) continue;
    common++;
    for (const [model,r] of peers) groups.get(model).common.push(r);
  }
  const models = [...groups.keys()].sort().map(model => {
    const {rows,usage,common:paired} = groups.get(model);
    const closed = rows.filter(r=>r.r !== null).sort((a,b)=>a.resolvedAt.localeCompare(b.resolvedAt));
    const stats = summarize(closed.map(r=>r.r));
    const missed = rows.filter(r=>r.classification === 'missed').length;
    return {model, signals:rows.length, missed, unknown:rows.length-missed-stats.count, ...stats,
      commonMeanR:summarize(paired).meanR, elapsedMs:mean(usage,'elapsedMs'),
      inputTokens:mean(usage,'inputTokens'), outputTokens:mean(usage,'outputTokens')};
  });
  return {scope:'OFFLINE_LABELED_SIGNALS_V1', unlabeled, unmatchedLabels:index.size, common, models};
}
