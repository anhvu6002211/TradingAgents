// Convert the terminal's tab-separated bar export. No MT5 library or connection.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { collectBars } from './forex-history.mjs';

const header = '<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>';
const numeric = /^\d+(?:\.\d+)?$/;

// Require an explicit server offset per file. Never infer it from the computer timezone.
export function parseExport(text, symbol, timeframe, offset) {
  const match = /^([+-])(\d{2}):([0-5]\d)$/.exec(offset);
  if (!match || offset === '-00:00') throw Error('OFFSET_REQUIRED');
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  if (minutes > 14 * 60 || minutes % 15) throw Error('INVALID_OFFSET');
  const shift = (match[1] === '+' ? minutes : -minutes) * 60000;
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2 || lines[0] !== header) throw Error('INVALID_MT5_HEADER');
  return lines.slice(1).map(line => {
    const cells = line.split('\t');
    const [day,clock,o,h,l,c,ticks,,spread] = cells;
    if (cells.length !== 9 || !/^\d{4}\.\d{2}\.\d{2}$/.test(day) || !/^\d{2}:\d{2}:\d{2}$/.test(clock) ||
        !cells.slice(2).every(v=>numeric.test(v)) || ![ticks,spread].every(v=>/^\d+$/.test(v)))
      throw Error('INVALID_MT5_ROW');
    const wall = `${day.replaceAll('.','-')}T${clock}.000Z`;
    const local = Date.parse(wall);
    if (!Number.isFinite(local) || new Date(local).toISOString() !== wall) throw Error('INVALID_MT5_TIME');
    return {symbol,timeframe,time_utc:new Date(local-shift).toISOString(),open:Number(o),high:Number(h),
      low:Number(l),close:Number(c),tick_volume:Number(ticks),spread_points:Number(spread)};
  });
}

export async function convertExports(out, args) {
  if (!args.length || args.length % 4) throw Error('MISSING_ARGUMENTS');
  const cutoff = Date.now(), input = [];
  for (let i=0; i<args.length; i+=4) {
    const [symbol,tf,offset,path] = args.slice(i,i+4);
    const bytes = await readFile(path);
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : 'utf-8';
    const text = new TextDecoder(encoding,{fatal:true}).decode(bytes);
    for (const row of parseExport(text,symbol,tf,offset)) input.push(row);
  }
  const {bars, duplicates, coverage} = collectBars(input,cutoff);
  await writeFile(out,Object.values(bars).flat().map(b=>JSON.stringify(b)+'\n').join(''),{flag:'wx',mode:0o600});
  return {duplicates, coverage};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await convertExports(process.argv[2],process.argv.slice(3)),null,2));
  } catch {
    console.error('Use a new output file and closed bars: forex-mt5-export.mjs out.jsonl SYMBOL TF ±HH:MM export.csv [...]');
    process.exitCode = 1;
  }
}
