import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseExport, convertExports } from './forex-mt5-export.mjs';

const sample = '<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>\r\n' +
  '2026.01.05\t01:00:00\t10\t12\t9\t11\t8\t0\t5\r\n';

test('terminal time uses explicit offset across UTC date boundary',()=>{
  const parse = offset=>parseExport(sample,'ETHUSDc','H4',offset)[0];
  assert.equal(parse('+02:00').time_utc,'2026-01-04T23:00:00.000Z');
  assert.equal(parse('-03:00').time_utc,'2026-01-05T04:00:00.000Z');
  for(const off of [undefined,'-00:00','+15:00','+04:61','+2']) assert.throws(()=>parse(off));
});
test('reject malformed columns, nonexistent dates, missing or non-numeric prices',()=>{
  for(const text of [sample.replace('<OPEN>','<LOW>'),sample.replace('01.05','02.30'),
    sample.replace('12\t','\t'),sample.replace('12\t','1e2\t')]) {
    assert.throws(()=>parseExport(text,'EURUSDc','M15','+00:00'));
  }
});
test('UTF-16LE BOM and UTF-8 exports across five symbols merge without overwriting',async ctx=>{
  const dir=await mkdtemp(join(tmpdir(),'desk-csv-'));
  ctx.after(()=>rm(dir,{recursive:true,force:true}));
  const a=join(dir,'a.csv'), b=join(dir,'b.csv'), out=join(dir,'candles.jsonl');
  await writeFile(a,'\uFEFF'+sample,'utf16le');
  await writeFile(b,sample);
  const args=['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc','ETHUSDc'].flatMap((s,i)=>[s,'H4','+02:00',i%2?a:b]);
  const summary=await convertExports(out,args);
  assert.equal(summary.coverage.XAUUSDc.H4.count,1);
  assert.equal((await readFile(out,'utf8')).trim().split('\n').length,5);
  await assert.rejects(convertExports(out,args),{code:'EEXIST'});
});
