// Optional, single-writer local journal. Never await storage from an execution callback.
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { projectSignals } from './forex-records.mjs';

export function signalJournal({dir, validators, warn, maxBytes = 16 * 1024 * 1024}) {
  const file = join(dir,'learning-signals.jsonl');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw Error('INVALID_LIMIT');
  let tail = Promise.resolve(), queued = 0, stopped = false;
  const warnings = new Set();
  function notice(reason) {
    if (warnings.has(reason)) return;
    warnings.add(reason);
    try { warn(reason); } catch { /* diagnostics must not interrupt the desk */ }
  }
  async function append(line) {
    if (stopped) return;
    const existing = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error('INVALID_DESTINATION');
    const handle = await open(file,existing ? 'a+' : 'ax+',0o600);
    try {
      const {size} = await handle.stat();
      if (size + Buffer.byteLength(line) > maxBytes) {
        stopped = true;
        notice('JOURNAL_FULL');
        return;
      }
      if (size) {
        const last = Buffer.alloc(1);
        await handle.read(last,0,1,size-1);
        if (last[0] !== 10) throw Error('PARTIAL_LINE');
      }
      await handle.appendFile(line,'utf8');
    } finally { await handle.close(); }
  }
  function record(event) {
    if (stopped || event?.type !== 'signal' || event.signal?.final === 'HOLD') return;
    if (queued >= 32) return notice('JOURNAL_BUSY');
    try {
      const [row] = projectSignals([event],Date.now(),validators).signals;
      if (!row) return notice('JOURNAL_INELIGIBLE');
      const line = JSON.stringify(row)+'\n';
      if (Buffer.byteLength(line) > 32768) return notice('JOURNAL_OVERSIZE');
      queued++;
      tail = tail.then(()=>append(line)).catch(()=>{
        stopped = true;
        notice('JOURNAL_IO_ERROR');
      }).finally(()=>{ queued--; });
    } catch { notice('JOURNAL_INVALID'); }
  }
  return {record, drain:()=>tail};
}
