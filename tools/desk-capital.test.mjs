import test from 'node:test';
import assert from 'node:assert/strict';
import {capitalDisplay} from './desk-capital.mjs';

const plan={ticket:1,identifier:2,symbol:'TEST',side:'buy',open_price:100,initial_sl:90,sl:99,tp:140,volume:1};
const row={ticket:1,identifier:2,symbol:'TEST',direction:'BUY',open_price:100,current_price:120,stop_loss:99,take_profit:140,volume:1,magic:26051,risk_known:true,risk_to_stop_account_currency:1};
const journal={read:()=>plan};
test('only matching Desk plans use original SL for R levels, never manual positions',()=>{
  const d=capitalDisplay(()=>1000);
  assert.deepEqual(d.view(1000,[row],journal).milestone,{symbol:'TEST',r:2,one:110,two:120});
  for(const other of [{magic:0},{identifier:3},{volume:2},{stop_loss:100}])assert.equal(d.view(1000,[{...row,...other}],journal).milestone,null);
  assert.equal(d.view(1000,[row],{read(){throw Error()}}).milestone,null);
  assert.deepEqual(d.view(1000,[{...row,direction:'SELL',current_price:80,stop_loss:101,take_profit:60}],{read:()=>({...plan,side:'sell',initial_sl:110,sl:101,tp:60})}).milestone,{symbol:'TEST',r:2,one:90,two:80});
});
test('sampled drawdown and risk only, throttled snapshot reads, fail closed for missing evidence',async()=>{
  let now=1000,equity=100,calls=0;
  const d=capitalDisplay(()=>now),client={async callTool(name,args){
    assert.equal(name,'mt5_get_account_snapshot');assert.deepEqual(args,{capital_only:true});calls++;
    return {equity,at:now,losses:2,dayPct:-3,weekPct:-6};
  }};
  await d.refresh(client);await d.refresh(client);assert.equal(calls,1);
  const data=d.view(now,[row],journal);assert.equal(data.riskPct,1);assert.equal(data.dayPct,-3);assert.ok(!('equity' in data));
  assert.equal(d.view(now,[{...row,risk_known:false}],journal).riskPct,null);
  now+=60001;equity=90;await d.refresh(client);assert.equal(d.view(now,[],journal).drawdownPct,10);
  assert.equal(d.view(now-26000,[],journal),null);
  now+=60001;await d.refresh({callTool(){throw Error()}});assert.equal(d.view(now,[],journal).drawdownPct,null);
});
