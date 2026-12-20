// Local files only. Do not import a Desk launcher or connect to a terminal.
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { tradingSymbols } from './deepseek-profile.mjs';
import { backtest, collectSignals } from './forex-backtest.mjs';
export { collectSignals };

const periods = { H4: 14400000, H1: 3600000, M15: 900000 };
const fields = ['time_utc','open','high','low','close','tick_volume','spread_points'];
const price = z.number().positive();
const barSchema = z.object({
  symbol: z.enum(tradingSymbols), timeframe: z.enum(Object.keys(periods)), time_utc: z.iso.datetime(),
  open: price, high: price, low: price, close: price,
  tick_volume: z.int().nonnegative(), spread_points: z.int().nonnegative().nullable(),
});

// Snapshot time is a tighter cutoff than import time. Never accept the forming bar even in old files.
function* expand(input, cutoff) {
  if (!input || input.mock || input.synthetic) throw Error('INVALID_SOURCE');
  if (!('timeframes' in input)) { yield [input, cutoff]; return; }
  const asOf = Date.parse(z.iso.datetime().parse(input.as_of_utc));
  if (input.analysis_allowed !== true || asOf > cutoff) throw Error('INVALID_SNAPSHOT');
  for (const timeframe of Object.keys(periods)) {
    const { quality:q, columns, rows } = input.timeframes[timeframe];
    if (q.valid !== true || q.stale !== false || q.errors?.length || JSON.stringify(columns) !== JSON.stringify(fields) ||
        !Array.isArray(rows) || !rows.length || rows.length > 2000 || (q.closed_count !== undefined && q.closed_count !== rows.length))
      throw Error('INVALID_FRAME');
    let last = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== fields.length || !(Date.parse(row[0]) > last)) throw Error('INVALID_ROW');
      last = Date.parse(row[0]);
      yield [{symbol:input.symbol, timeframe, ...Object.fromEntries(fields.map((f,i)=>[f,row[i]]))}, asOf];
    }
    if (Date.parse(z.iso.datetime().parse(q.last_closed_close_utc)) !== last + periods[timeframe] ||
        (q.last_closed_open_utc !== undefined && Date.parse(z.iso.datetime().parse(q.last_closed_open_utc)) !== last))
      throw Error('FRAME_TIME_MISMATCH');
  }
}

export function collectBars(inputs, cutoff) {
  if (!Number.isSafeInteger(cutoff) || cutoff <= 0) throw Error('INVALID_CUTOFF');
  const bars = { H4:[], H1:[], M15:[] }, seen = new Map();
  let duplicates = 0;
  for (const input of inputs) for (const [raw, until] of expand(input, cutoff)) {
    const b = barSchema.parse(raw);
    const t = Date.parse(b.time_utc), period = periods[b.timeframe];
    if (!(t > 0) || t % Math.min(period, periods.H1) || t + period > until ||
        b.low > Math.min(b.open,b.close) || b.high < Math.max(b.open,b.close)) throw Error('INVALID_BAR');
    b.time_utc = new Date(t).toISOString();
    const key = `${b.symbol}:${b.timeframe}:${t}`;
    if (seen.has(key)) {
      if (JSON.stringify(seen.get(key)) !== JSON.stringify(b)) throw Error('CONFLICTING_BAR');
      duplicates++;
    } else {
      seen.set(key,b);
      bars[b.timeframe].push(b);
    }
  }
  const coverage = {};
  for (const symbol of tradingSymbols) coverage[symbol] = {};
  for (const [tf, series] of Object.entries(bars)) {
    series.sort((a,b)=>a.time_utc.localeCompare(b.time_utc) || a.symbol.localeCompare(b.symbol));
    for (const symbol of tradingSymbols) coverage[symbol][tf] = {count:0, gaps:0};
    for (const b of series) {
      const c = coverage[b.symbol][tf];
      if (c.count) {
        const delta = Date.parse(b.time_utc) - Date.parse(c.last);
        if (delta < periods[tf]) throw Error('OVERLAPPING_BARS');
        if (delta > periods[tf]) c.gaps++;
      } else c.first = b.time_utc;
      c.last = b.time_utc;
      c.count++;
    }
  }
  return {bars, duplicates, coverage};
}

async function readRows(path) {
  const rows = [];
  for await (const line of createInterface({input:createReadStream(path,'utf8'),crlfDelay:Infinity})) {
    if (line.trim()) rows.push(JSON.parse(line.trim()));
  }
  return rows;
}

export async function collectFiles(historyPath, signalPath, out, cutoff = Date.now(), modelPath) {
  const {bars, duplicates, coverage} = collectBars(await readRows(historyPath), cutoff);
  const {signals, skipped} = collectSignals(await readRows(signalPath), cutoff);
  const modelLabels = modelPath === undefined ? [] : await readRows(modelPath);
  const report = backtest(signals,bars.M15,{cutoff,modelLabels});
  const summary = {cutoff:new Date(cutoff).toISOString(),coverage,duplicates,skipped,signals:signals.length,
    scored:report.baseline.count};
  // Refuse existing directories. A complete manifest is written last.
  await mkdir(out,{mode:0o700});
  const save = (name, data) => writeFile(join(out,name),data,{flag:'wx',mode:0o600});
  const jsonl = rows => rows.map(row=>JSON.stringify(row)+'\n').join('');
  for (const [tf,rows] of Object.entries(bars)) await save(`closed-${tf.toLowerCase()}.jsonl`,jsonl(rows));
  await save('signals.jsonl',jsonl(signals));
  await save('report.json',JSON.stringify(report,null,2));
  await save('manifest.json',JSON.stringify(summary,null,2));
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (![5,6].includes(process.argv.length)) throw Error();
    const [, , history, signals, output, models] = process.argv;
    const summary = await collectFiles(history, signals, output, Date.now(), models);
    console.log(JSON.stringify(summary,null,2));
    if (!summary.scored) process.exitCode = 2;
  } catch {
    console.error('Import failed. Check local JSONL inputs and use a new directory: forex-history.mjs bars.jsonl signals.jsonl output [models.jsonl]');
    process.exitCode = 1;
  }
}
