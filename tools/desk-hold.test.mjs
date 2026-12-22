// Entirely synthetic, including the staged engine client. No broker or provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import {positionState,readExposure,gapSamples} from './desk-hold.mjs';
import {deskAnalyzer} from './deepseek-live.mjs';
import {snapshotFixture, ready, sizeArgs, sized} from './forex-context-fixture.mjs';

for (const approved of [true,false]) test(`restricted sizing evidence without private fields: ${approved}`,async()=>{
  const symbol='EURUSDc', p=ready(symbol), calls=[], observed=[];
  const client={model:'offline',async *stream({system,messages}){
    const usage={inputTokens:1,outputTokens:1};
    if(system.includes('You are the independent Risk Challenger')) {
      if(!messages.some(m=>m.role==='tool')) {
        yield {type:'tool-call',callId:'sizing',name:'mt5_calculate_position_size',args:{...sizeArgs(p),proposal_id:p.proposal_id,order_type:'LIMIT'}};
        yield {type:'finish',reason:'tool-calls',usage};return;
      }
      observed.push(JSON.stringify(messages.filter(m=>m.role==='tool')));
    }
    yield {type:'text',text:'Synthetic HOLD report'};yield {type:'finish',reason:'stop',usage};
  }};
  const analyze=deskAnalyzer(client,[symbol],true,()=> 'FLAT');
  const result=await analyze(`Read-only Forex desk run for ${symbol}.`,new AbortController().signal,undefined,
    {async callTool(name,args){calls.push(name);if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol);
      assert.deepEqual(args,sizeArgs(p));
      return {...sized(args,Date.now()),approved,decision:approved?'RISK_APPROVED':'HOLD',volume:12.34567,reasons:['PRIVATE_FIXTURE']};}});
  assert.equal(result.entryTrials[0]?.type,'LIMIT');
  assert.equal(result.status,'completed');assert.deepEqual(calls,['mt5_get_market_snapshot','mt5_calculate_position_size']);
  assert.equal(observed.length,1);assert.match(observed[0],approved?/RISK_APPROVED|Sizing verified/:/HOLD/);
  assert.doesNotMatch(observed[0],/PRIVATE_FIXTURE|undefined lot|12\.34567/);
});

test('only a recent, verified, unlocked position poll is evidence',()=>{
  const now=100000, base={checked:now-25000,locked:false,positions:[]};
  assert.equal(positionState(base,now),'FLAT');
  assert.equal(positionState({...base,positions:[{}]},now),'OCCUPIED');
  for(const delta of [{checked:0},{checked:now+1},{checked:now-25001},{positions:null},{locked:true},{locked:undefined}])
    assert.equal(positionState({...base,...delta},now),'UNKNOWN');
  for(const read of [()=>{throw Error('test')},()=>({positions:[]}),()=>true,()=>null])assert.equal(readExposure(read),'UNKNOWN');
});

test('weekend hints are symbol and timestamp specific; incomplete data is not evidence',()=>{
  const frame={quality:{valid:true,stale:false,last_closed_close_utc:'2026-01-04T23:00:00Z'},columns:['time_utc'],
    rows:[['2026-01-02T21:00:00Z'],['2026-01-04T22:00:00Z']]};
  const sample=symbol=>gapSamples({symbol,timeframes:{H1:frame}}).H1;
  assert.equal(sample('EURUSDc').hint,'WEEKEND_POSSIBLE');
  assert.equal(sample('BTCUSDc').hint,'UNEXPLAINED');
  frame.rows[0][0]='2026-01-04T19:00:00Z';
  assert.equal(sample('EURUSDc').hint,'UNEXPLAINED');
  frame.rows[0][0]='invalid';assert.equal(sample('EURUSDc'),undefined);
});

test('XAU H1: only exact reference breaks, including both DST weekends, are possible closures',()=>{
  const sample=(times,symbol='XAUUSDc')=>gapSamples({symbol,timeframes:{H1:{columns:['time_utc'],
    rows:times.map(t=>[t+':00:00Z']),quality:{valid:true,stale:false,
      last_closed_close_utc:new Date(Date.parse(times.at(-1)+':00:00Z')+3600000).toISOString()}}}}).H1;
  const winter=['2026-12-21T21','2026-12-21T23'];
  for(const pair of [winter,['2026-06-22T20','2026-06-22T22'],['2026-03-06T21','2026-03-08T22'],
    ['2026-10-30T20','2026-11-01T23']]) assert.equal(sample(pair).hint,'SESSION_POSSIBLE');
  for(const times of [['2026-12-21T20','2026-12-21T22'],['2026-12-18T21','2026-12-20T22'],
    ['2026-12-21T21','2026-12-22T00'],[...winter,'2026-12-22T01']]) assert.equal(sample(times).hint,'UNEXPLAINED');
  assert.equal(sample(winter,'BTCUSDc').hint,'UNEXPLAINED');
});

test('XAU M15: only exact gold closures are possible; mixed or shifted gaps are unexplained',()=>{
  const sample=(times,symbol='XAUUSDc')=>gapSamples({symbol,timeframes:{M15:{columns:['time_utc'],
    rows:times.map(t=>[t+':00Z']),quality:{valid:true,stale:false,
      last_closed_close_utc:new Date(Date.parse(times.at(-1)+':00Z')+900000).toISOString()}}}}).M15;
  const winter=['2026-12-21T21:45','2026-12-21T23:00'];
  for(const pair of [winter,['2026-06-22T20:45','2026-06-22T22:00']]) assert.equal(sample(pair).hint,'SESSION_POSSIBLE');
  for(const times of [['2026-12-21T21:30','2026-12-21T22:45'],['2026-12-21T21:45','2026-12-21T22:15'],
    [...winter,'2026-12-22T01:00']]) assert.equal(sample(times).hint,'UNEXPLAINED');
  assert.equal(sample(winter,'BTCUSDc').hint,'UNEXPLAINED');
});

test('restricted adapter supplies only an enum to Trader, Challenger and Main; rechecks after eight reports',async()=>{
  const symbol='EURUSDc', prompts=[],calls=[];
  const client={model:'offline',async *stream({system,messages,tools}){
    prompts.push({system,messages,tools});
    yield {type:'text',block:'0',text:system.startsWith('Synthesize') ? `FINAL_DECISION: {"symbol":"${symbol}","decision":"HOLD"}` : 'Synthetic report'};
    yield {type:'finish',reason:'stop',usage:{inputTokens:1,outputTokens:1}};
  }};
  const polls=['FLAT','UNKNOWN'];
  const analyze=deskAnalyzer(client,[symbol],true,()=>polls.shift());
  const result=await analyze(`Read-only Forex desk run for ${symbol}.`,new AbortController().signal,undefined,
    {async callTool(name){calls.push(name);return {...snapshotFixture(symbol),account:'PRIVATE_FIXTURE',specs:{point:0.00001,secret:'PRIVATE_FIXTURE'},limits_points:{max_entry_deviation:30}};}});
  assert.match(JSON.stringify(prompts),/market_max_points/);
  assert.match(JSON.stringify(prompts),/limit_max_points/);
  assert.equal(result.status,'completed');assert.equal(result.exposure,'FLAT');assert.equal(result.exposureAfter,'UNKNOWN');
  assert.equal(prompts.filter(p=>p.system.includes('Desk position observation at analysis start: FLAT')).length,2);
  assert.match(JSON.stringify(prompts.find(p=>p.system.startsWith('Synthesize'))),/Desk position state at start: FLAT/);
  assert.doesNotMatch(JSON.stringify(prompts),/PRIVATE_FIXTURE|mt5_get_open_positions|mt5_get_account_snapshot|undefined lot/);
  assert.deepEqual(calls,['mt5_get_market_snapshot']);
});
