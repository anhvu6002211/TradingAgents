import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {coinCatalog} from './desk-coins.mjs';
import {shadowScanner,primaryPair,secondary} from './desk-scanner.mjs';

test('coin inventory is cached, display-only and rejects malformed output',async()=>{
  let t=0,calls=0;
  const catalog=coinCatalog(async()=>++calls===1?['BTCUSDc','ETHUSDc','SOLUSDc']:['<test>'],()=>t);
  await catalog.poll();await catalog.poll();
  assert.equal(calls,1);assert.match(catalog.status(),/Chỉ hiển thị.*SOLUSDc/);
  assert.ok(!secondary.includes('SOLUSDc'));
  t+=3600000;await catalog.poll();assert.match(catalog.status(),/Chưa đọc/);
  catalog.stop(); t+=3600000;await catalog.poll();assert.equal(calls,2);
});
test('only explicit zero commission accepts zero-fee Top 1; never replay saved candidates',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-coins-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const at=Date.UTC(2026,11,23,10), close=new Date(at).toISOString();
  const markets=()=>primaryPair.map(symbol=>({symbol,failed:false,running:false,dataIssue:null,feeIssue:null,
    total:8,completed:8,analyzedH1Close:close,result:{at:close,displayStatus:'HOLD',final:'HOLD',duplicate:false}}));
  for(const [zeroCommission,fee,expected] of [[true,0,1],[false,0,0],[true,-1,0],[true,undefined,0]]){
    const file=join(dir,`${zeroCommission}-${fee}`);let calls=0,requested;
    const make=()=>shadowScanner({file,focused:true,zeroCommission,allowed:()=>true,markets,now:()=>at,onTop:()=>calls++,
      read:async req=>{requested=req.zeroCommission;return {at,valid:1,quotes:{},rows:[{symbol:'AUDUSDc',side:1,score:85,rr:2,entry:1.2,fee}]};}});
    await make().poll();assert.equal(requested===true,zeroCommission);assert.equal(calls,expected);
    const next=make();await next.poll();assert.notEqual(next.view().status,'ERROR');assert.equal(calls,expected);
  }
});
