// Offline regression: run the 8795 adapter and staged engine with scripted text blocks only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deskAnalyzer } from './deepseek-live.mjs';
import { snapshotFixture } from './forex-context-fixture.mjs';
import { readDecision } from '../.forex-desk/deepseek-live-build/forex/entry-contract.js';

import {formatDeskEvent} from './deepseek-profile.mjs';

const symbol = 'BTCUSDc';
test('8/8 specialists cannot mask a failed XAU synthesis or expose the response',async()=>{
  const name='XAUUSDc';
  const client={model:'offline',async *stream({system}){
    const main=system.startsWith('Synthesize');
    yield {type:'text',block:'0',text:main?'private partial output':'Synthetic report'};
    yield {type:'finish',reason:main?'error':'stop',usage:{inputTokens:1,outputTokens:1}};
  }};
  const analyze=deskAnalyzer(client,[name],true);
  const result=await analyze(`Read-only Forex desk run for ${name}.`,new AbortController().signal,
    undefined,{async callTool(){return snapshotFixture(name);}});
  assert.equal(result.agents.length,8);
  assert.equal(result.status,'failed');
  assert.equal(result.failureCode,'MAIN_PROVIDER');
  const error={type:'error',message:name+': private partial output',failureCode:result.failureCode};
  assert.equal(formatDeskEvent(error),'error XAUUSDc MAIN_PROVIDER');
  assert.equal(formatDeskEvent({...error,failureCode:'private partial output'}),'error XAUUSDc ANALYSIS_FAILED');
});
const hold = JSON.stringify({symbol, decision:'HOLD', entry:null, stop_loss:null, take_profit:[]});
const marker = 'FINAL_DECISION';
const parse = answer => readDecision(answer, symbol, marker);
async function synthesize(parts) {
  const client = { model:'offline', async *stream({system}) {
    const blocks = system.startsWith('Synthesize') ? parts : ['Synthetic report'];
    for (const [i,text] of blocks.entries()) yield {type:'text',block:String(i),text};
    yield {type:'finish',reason:'stop',usage:{inputTokens:1,outputTokens:1}};
  }};
  const analyze = deskAnalyzer(client,[symbol],true);
  const result = await analyze(`Read-only Forex desk run for ${symbol}.`,new AbortController().signal,
    undefined,{async callTool(name,args){
      assert.equal(name,'mt5_get_market_snapshot');
      assert.equal(args.symbol,symbol);
      return snapshotFixture(symbol);
    }});
  assert.equal(result.status,'completed');
  assert.equal(result.agents.length,8);
  return result.answer;
}

test('BTC HOLD split across text blocks is readable without relaxing the shared parser',async()=>{
  const blocks = ['FINAL_D',`ECISION: ${hold}`];
  assert.equal(parse(blocks.join('\n\n')),null);
  const answer = await synthesize(blocks);
  assert.equal(answer,`${marker}: ${hold}`);
  assert.equal(parse(answer).decision,'HOLD');
});
for(const decision of ['BUY','SELL'])test(`split ${decision} stays blocked; intact proposal stays intact`,async()=>{
  const payload = JSON.stringify({symbol,decision,order_type:'MARKET',proposal_id:'p1',entry:10,
    stop_loss:decision==='BUY'?9:11,take_profit:[decision==='BUY'?12:8],status:'READY_TO_EXECUTE',trigger:{kind:'IMMEDIATE'}});
  const intact = `${marker}: ${payload}`;
  assert.equal(await synthesize([intact]),intact);
  assert.equal(parse(intact).decision,decision);
  const parts=['FINAL_D',`ECISION: ${payload}`];
  const broken=await synthesize(parts);
  assert.equal(broken,parts.join('\n\n'));
  assert.equal(parse(broken),null);
});
test('wrong symbol, duplicate key, extra text and broken JSON are not repaired',async()=>{
  for(const payload of [hold.replace(symbol,'ETHUSDc'),hold.replace('{','{"decision":"BUY",'),hold+' trailing',hold.slice(0,-1),hold.replace('HOLD','HO\n\nLD')]) {
    const parts=['FINAL_D',`ECISION: ${payload}`];
    const answer=await synthesize(parts);
    assert.equal(answer,parts.join('\n\n'));
    assert.equal(parse(answer),null);
  }
});
