// Offline only. All context sizes below are synthetic, not provider specifications.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODEL } from '../dist/contracts/limits.js';
import { FOREX_AGENT_NAMES as names } from '../dist/forex/catalog.js';
import { deskModelResolver } from '../dist/forex/model-context.js';
import { createEngine } from '../dist/engine/factory.js';
import { AiBudgetGuard } from '../dist/forex/ai-budget.js';

const base = {provider:'openai-compatible', model:'startup', baseURL:'https://startup.invalid/v1',
  contextWindow: 90000, thinking:'none', sampling:{thinking:{}, plain:{}}};
const config = (main, specialist = main) => ({models:{main,...Object.fromEntries(names.map(n=>[n,specialist]))}});
const report = data => Response.json({data});

test('override first, one pending probe for nine identical routes; endpoint and expiry isolate cache', async () => {
  const calls = [];
  let now = 0;
  const full = config('jpt/gpt-6.3-astra');
  const resolve = deskModelResolver({fetch: async url => {
    calls.push(url);
    return report([{id:'startup',max_model_len:90000},{id:full.models.main,
      max_model_len:url.includes('second') ? 16000 : 24000,max_input_tokens:13000}]);
  }},()=>now);
  const overrides = {...full,baseURL:'https://first.invalid/v1'};
  const [a,b] = await Promise.all([resolve(base,overrides),resolve(base,overrides)]);
  assert.deepEqual(calls,['https://first.invalid/v1/models']);
  assert.equal(base.contextWindow,90000);
  assert.equal(a.model.contextWindow,undefined);
  assert.equal(a.contextWindow,24000);
  assert.equal(b.modelLimits.input,13000);
  assert.equal(names.length,8);
  for(const name of names){
    const id=a.routing.catalog.agents.find(s=>s.name===name).model;
    assert.equal(id,a.model.model);
    assert.equal(a.agentContexts.get(id).contextWindow,24000);
    assert.equal(a.agentContexts.get(id).inputLimit,13000);
  }
  assert.equal((await resolve(base,{...full,baseURL:'https://second.invalid/v1'})).contextWindow,16000);
  now+=301000;
  await resolve(base,overrides);
  assert.equal(calls.length,3);
});

test('no specialist inherits startup or Main limits; missing and invalid metadata fall back conservatively',async()=>{
  const cfg=config('startup','other');cfg.models[names[0]]='unknown';
  const resolve=deskModelResolver({fetch:async()=>report([
    {id:'startup',max_model_len:110000,max_input_tokens:80000,max_output_tokens:5000},
    {id:'other',max_model_len:12000,max_input_tokens:10000,max_output_tokens:700},
    {id:'unknown',max_model_len:-1,max_input_tokens:'123',max_output_tokens:0},
  ])});
  const result=await resolve(base,cfg);
  assert.equal(result.main.contextWindow,90000);
  assert.equal(result.main.inputLimit,80000);
  assert.equal(result.main.maxOutputTokens,5000);
  assert.equal(result.routing.agentModels.get('other').contextWindow,undefined);
  assert.equal(result.agentContexts.get('other').contextWindow,12000);
  assert.equal(result.agentContexts.get('other').inputLimit,10000);
  assert.equal(result.agentContexts.get('other').maxOutputTokens,700);
  assert.equal(result.agentContexts.get('unknown').contextWindow,MODEL.fallbackContextWindow);
  assert.equal(result.agentContexts.get('unknown').inputLimit,MODEL.fallbackContextWindow);
  const offline=deskModelResolver({fetch:async()=>{throw Error('offline')}});
  const fallback=await offline(base,{...config('startup'),baseURL:'https://different.invalid/v1'});
  assert.equal(fallback.main.fallbackWindow,true);
  assert.equal(fallback.main.contextWindow,MODEL.fallbackContextWindow);
});

test('invalid specialist routing is refused before metadata transport',async()=>{
  let calls=0;
  const resolve=deskModelResolver({fetch:async()=>{calls++;return report([])}});
  await assert.rejects(resolve(base,config('main','')),/Missing or invalid model/);
  assert.equal(calls,0);
});

test('delegated spec enforces its own input ceiling and output cap in a synthetic non-trading turn',async()=>{
  for(const input of [8,16000]){
    const ctx=await deskModelResolver({fetch:async()=>report([
      {id:'root',max_model_len:64000,max_input_tokens:48000,max_output_tokens:4000},
      {id:'child',max_model_len:24000,max_input_tokens:input,max_output_tokens:400},
    ])})(base,config('root','child'));
    const requests=[];
    const fetch=async (url,init)=>{
      const body=JSON.parse(init.body);
      requests.push([body.model,body.max_tokens]);
      const first=requests.length===1;
      const delta=first?{role:'assistant',tool_calls:[{index:0,id:'mock',type:'function',function:{name:'run_agent',
        arguments:JSON.stringify({agent:'test-reader',title:'Fixture',brief:'Read the fixture only.'})}}]}:{role:'assistant',content:'Fixture complete.'};
      const stream=[delta,{}].map((d,i)=>'data: '+JSON.stringify({id:'sim',object:'chat.completion.chunk',created:1,model:body.model,
        choices:[{index:0,delta:d,finish_reason:i?(first?'tool_calls':'stop'):null}]})+'\n\n').join('')+'data: [DONE]\n\n';
      return new Response(stream,{headers:{'content-type':'text/event-stream'}});
    };
    const engine=createEngine({...ctx,version:'offline',fetch,providers:{},agentModels:ctx.routing.agentModels,
      catalog:{skills:[],notices:[],agents:[{name:'test-reader',label:'Fixture',model:'child',description:'Read the fixture.',
        prompt:'Report only this synthetic example.',tier:'quick',tools:[],skills:[],steps:2,source:'test'}]}});
    const turn=engine.ask('Read the fixture.');
    const events=[];
    for await(const e of turn.events)events.push(e.event);
    assert.equal((await turn.outcome).status,'completed');
    assert.deepEqual(requests[0],['root',4000]);
    assert.deepEqual(requests.filter(([model])=>model==='child'),input===8?[]:[['child',400]]);
    if(input===8)assert.ok(events.some(e=>e.type==='agent.failed' && e.error.kind==='context'));
  }
});

test('standalone low budget stops after three simulated runs',()=>{
  const budget=new AiBudgetGuard({maxRunsPerDay:3,maxTokensPerDay:3000});
  for(let i=0;i<3;i++){
    assert.equal(budget.check().allowed,true);
    budget.record({inputTokens:800,outputTokens:200});
  }
  assert.equal(budget.check().allowed,false);
});
