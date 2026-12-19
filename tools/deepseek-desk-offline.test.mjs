import test from 'node:test';
import assert from 'node:assert/strict';
const base = `../.forex-desk/historical-smoke-hj1Cr2/snapshot/${process.argv.includes('--staged') ? 'check-dist' : 'dist'}/`;
const { DeskStatus } = await import(base + 'forex/desk-status.js');
const { DeskReports, deskResearch } = await import(base + 'forex/desk-research.js');
const { ForexDeskRunner } = await import(base + 'forex/desk-runner.js');
const { createForexCatalog, FOREX_AGENT_NAMES } = await import(base + 'forex/catalog.js');
const { Engine } = await import(base + 'engine/engine.js');
const { ToolRegistry } = await import(base + 'tools/index.js');
const { createMt5Tools } = await import(base + 'forex/mt5-tools.js');
const symbol = 'BTCUSDc';
test('Desk factory: actual adapter with in-memory SSE only, eight reports precede main',async()=>{
  const {createForexMt5Engine}=await import(base+'forex/engine.js');
  const requests=[];
  const mockFetch=async(_url,init)=>{
    const request=JSON.parse(init.body); requests.push(request);
    const delta={role:'assistant',content:'FINAL_DECISION: {"symbol":"BTCUSDc","decision":"HOLD"}'};
    const frame={id:'mock',object:'chat.completion.chunk',created:1,model:'offline',choices:[{index:0,delta,finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  };
  const mt5={async callTool(name){assert.equal(name,'mt5_get_market_snapshot');return {symbol,analysis_allowed:true,tick:{fresh:true,time_utc:new Date().toISOString()}};}};
  const {engine}=createForexMt5Engine({model:{provider:'openai-compatible',baseURL:'https://offline.invalid/v1',model:'chib/deepseek-v4.1-flash'},version:'test',fetch:mockFetch,providers:{},catalog:{agents:[],skills:[],notices:[]},researchPlan:deskResearch(symbol),contextWindow:64000},{mt5,marketTools:mt5});
  const turn=engine.ask('Test only');const reports=new DeskReports();
  for await (const event of turn.events) reports.observe(event);
  const outcome=await turn.outcome;
  assert.deepEqual(reports.summary().diagnostics,[]); assert.equal(outcome.status,'completed');
  assert.equal(requests.length,9);const last=requests.at(-1);
  assert.equal(last.messages.filter(m=>m.role==='tool').length,9);
  assert.ok(!last.tools.some(t=>t.function.name==='run_agent'));
});
test('32k Desk: long reports, H4/H1/M15 candles and multiple Bull tool calls still allow 8/8',async()=>{
  const {createForexMt5Engine}=await import(base+'forex/engine.js');
  const requests=[]; const stamp=new Date().toISOString();
  const candles=Array.from({length:48},(_,i)=>({time_utc:new Date(Date.now()-(48-i)*3600000).toISOString(),open:46700.123,high:47011.312,low:46600.123,close:46800.123,tick_volume:12345,spread_points:640,closed:true}));
  const mockFetch=async(_url,init)=>{
    const request=JSON.parse(init.body); requests.push(request);
    const system=request.messages[0].content;
    const bull=system.includes('You are the Bull Researcher');
    const fetchBars=bull&&!request.messages.some(m=>m.role==='tool');
    const role=system.includes('You are the Trader Agent')?'TRADER':system.includes('You are the independent Risk Challenger')?'RISK':'ANALYST';
    const content=system.includes('eight-agent Forex Trading Desk')?'FINAL_DECISION: {"symbol":"BTCUSDc","decision":"HOLD"}':`${role}-BEGIN ${'Verified trend with uncertainty. '.repeat(190)} ${role}-END HOLD`;
    const delta=fetchBars?{role:'assistant',tool_calls:['H4','H1','M15'].map((timeframe,index)=>({index,id:`bars_${index}`,type:'function',function:{name:'mt5_get_closed_candles',arguments:JSON.stringify({symbol,timeframe,count:48})}}))}:{role:'assistant',content};
    const frame={id:'mock',object:'chat.completion.chunk',created:1,model:'offline',choices:[{index:0,delta,finish_reason:fetchBars?'tool_calls':'stop'}]};
    return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  };
  const mt5={async callTool(name,args){
    if(name==='mt5_get_closed_candles')return {symbol,timeframe:args.timeframe,quality:{valid:true,stale:false},candles:candles.slice(-args.count)};
    assert.equal(name,'mt5_get_market_snapshot');return {symbol,as_of_utc:stamp,analysis_allowed:true,tick:{fresh:true,time_utc:stamp},timeframes:Object.fromEntries(['H4','H1','M15'].map(tf=>[tf,{quality:{valid:true,stale:false},rows:candles.map(c=>Object.values(c).slice(0,7))}]))};
  }};
  const {engine}=createForexMt5Engine({model:{provider:'openai-compatible',baseURL:'https://offline.invalid/v1',model:'chib/deepseek-v4.1-flash'},version:'test',fetch:mockFetch,providers:{},catalog:{agents:[],skills:[],notices:[]},researchPlan:deskResearch(symbol),contextWindow:32768},{mt5,marketTools:mt5});
  const turn=engine.ask('Test only');const reports=new DeskReports();
  for await (const event of turn.events) reports.observe(event);
  const outcome=await turn.outcome;
  assert.deepEqual(reports.summary().diagnostics,[]);assert.equal(outcome.status,'completed',outcome.error?.kind);
  assert.equal(requests.length,10);assert.equal(reports.summary().agents.length,8);
  const main=JSON.stringify(requests.at(-1).messages);
  for(const role of ['TRADER','RISK']) assert.ok(main.includes(`${role}-BEGIN ${'Verified trend with uncertainty. '.repeat(190)} ${role}-END HOLD`));
  assert.match(main,/ANALYST-END HOLD/);assert.match(main,/EXCERPTS ONLY/);
  const bull=requests.find(r=>r.messages[0].content.includes('You are the Bull Researcher') && r.messages.some(m=>m.role==='tool'));
  const bars=bull.messages.filter(m=>m.role==='tool');
  assert.equal(bars.length,3);
  for(const bar of bars){
    const text=JSON.stringify(bar.content);
    assert.match(text,/columns/);assert.match(text,/spread_points/);assert.match(text,/quality/);
    assert.ok(text.includes(candles[0].time_utc) && text.includes(candles.at(-1).time_utc));
  }
  assert.match(JSON.stringify(bull.messages),/EXCERPTS ONLY/);
});
test('isolated web API shows connection independently of markets, preserves read-only controls',async()=>{
  const {startWebServer}=await import(base+'forex/web.js');
  const {once}=await import('node:events');
  const d=new DeskStatus(10000);d.poll({GBPUSDc:stale,BTCUSDc:fresh},'2026-12-19T05:30:00Z');
  const web=startWebServer({port:0,runner:{paused:false,analyzing:false},deskStatus:()=>d.snapshot(),readOnlyReal:true,signals:()=>[],queue:{snapshot:()=>({tradingEnabled:false,autoTrade:false,pending:[],outcomes:[]})}},()=>{});
  try {
    await once(web.server,'listening'); const host='http://127.0.0.1:'+web.server.address().port;
    const state=await (await fetch(host+'/api/state')).json();assert.equal(state.mt5Ok,true);assert.match(state.markets.GBPUSDc,/cuối tuần/);
    const page=await (await fetch(host+'/')).text();assert.match(page,/id="markets"/);assert.match(page,/Chuyên gia/);
    assert.equal(state.autoTrade,false);assert.equal(state.tradingEnabled,false);
    d.offline();assert.equal((await (await fetch(host+'/api/state')).json()).mt5Ok,false);
  } finally {web.close();}
});
const usage = { inputTokens: 1, outputTokens: 1 };
const fresh = { ok: true, h1_valid: true, h1_stale: false, last_closed_h1_open_utc: '2026-12-19T04:00:00Z', tick_fresh: true, problems: [] };
const stale = { ...fresh, h1_stale: true, tick_fresh: false };
async function simulate({ fail, allowed = true, agents = createForexCatalog().agents } = {}) {
  const client = { model: 'offline', async *stream(request) {
    if (fail && request.system.includes(fail)) {
      yield { type: 'error', error: { kind: 'auth', message: 'private-test-marker' } }; return;
    }
    yield { type: 'text', text: 'FINAL_DECISION: {"symbol":"BTCUSDc","decision":"HOLD"}' };
    yield { type: 'finish', reason: 'stop', usage };
  }};
  const tools = createMt5Tools({ async callTool(name) {
    assert.equal(name, 'mt5_get_market_snapshot');
    return { symbol, analysis_allowed: allowed, tick: { fresh: true, time_utc: new Date().toISOString() } };
  }});
  const reports = new DeskReports();
  const engine = new Engine({ client, registry: new ToolRegistry(tools), version: 'test',
    agents: agents.map(a=>({...a,tools:a.tools.filter(name=>tools.some(t=>t.name===name))})),
    main: { name: 'main', tools: tools.map(t=>t.name), system: 'Synthesize', caps: { steps: 30 }, researchPlan: deskResearch(symbol, reports) } });
  const calls = [], errors = [];
  const turn = engine.ask('Test only');
  for await (const envelope of turn.events) {
    reports.observe(envelope);
    const e = envelope.event;
    if(e.type==='tool.called' && e.name==='run_agent') calls.push(e.args);
    if(e.type==='tool.failed') errors.push(e.error.kind);
  }
  return { ...reports.summary(), calls, errors, outcome: await turn.outcome };
}
test('Full turn: four analysts, both researchers, trader and challenger; no model delegation needed', async () => {
  const r = await simulate();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.calls.map(c=>c.agent), FOREX_AGENT_NAMES);
  assert.deepEqual(r.calls.map(c=>c.evidence.length), [1,1,1,1,5,5,7,8]);
  assert.deepEqual(r.agents, FOREX_AGENT_NAMES);
  assert.deepEqual(r.diagnostics, []);
  assert.equal(r.outcome.status, 'completed');
  assert.match(r.outcome.answer, /HOLD/);
  assert.equal(r.outcome.usage.inputTokens,9);
});
test('missing catalog role stops synthesis and records the invalid delegation', async () => {
  const r = await simulate({ agents: createForexCatalog().agents.filter(a=>a.name !== 'fx-bear-researcher') });
  assert.equal(r.outcome.status,'failed');
  assert.ok(r.diagnostics.includes('fx-bear-researcher: tool:invalid_arguments'), JSON.stringify(r.diagnostics));
  assert.ok(r.diagnostics.includes('fx-trader-agent: not_started'));
});
test('provider failure does not leak raw messages; dependent stages do not run', async () => {
  const r = await simulate({ fail: 'You are the Forex Technical Analyst' });
  assert.equal(r.outcome.status,'failed');
  assert.ok(r.diagnostics.includes('fx-technical-analyst: failed:auth'),JSON.stringify(r.diagnostics));
  assert.doesNotMatch(r.diagnostics.join(),/private-test-marker/);
  assert.equal(r.calls.length,4);
});
test('invalid snapshot never spends a model call', async () => {
  const r = await simulate({allowed:false});
  assert.ok(r.diagnostics.includes('MT5: snapshot_not_ready'));
  assert.equal(r.calls.length,0); assert.equal(r.outcome.status,'failed'); assert.equal(r.outcome.usage.inputTokens,0);
});
test('capped/empty reports are not completions',()=>{
  const reports = new DeskReports();
  for (const [run,event] of [['a',{type:'agent.started',agent:FOREX_AGENT_NAMES[0]}],['b',{type:'agent.started',agent:FOREX_AGENT_NAMES[1]}],['a',{type:'agent.capped',cap:'time',report:'partial'}],['b',{type:'agent.completed',report:' '}]] ) reports.observe({run,event});
  assert.equal(reports.summary().agents.length,0); assert.match(reports.summary().diagnostics.join(),/capped:time.*empty_report/);
});
test('weekend estimates are separate from transport, stale crypto and NY Friday hours',()=>{
  let now=0; const d=new DeskStatus(10000,()=>now);
  assert.equal(d.snapshot().mt5Ok,null);
  d.poll({BTCUSDc:fresh,EURUSDc:stale,XAUUSDc:stale},'2026-12-19T05:30:00Z');
  assert.equal(d.snapshot().mt5Ok,true); assert.match(d.snapshot().markets.EURUSDc,/cuối tuần/); assert.match(d.snapshot().markets.BTCUSDc,/sẵn sàng/);
  d.poll({BTCUSDc:stale,GBPUSDc:stale},'2026-12-18T18:30:00Z');
  assert.doesNotMatch(d.snapshot().markets.GBPUSDc,/cuối tuần/);
  d.poll({BTCUSDc:stale},'2026-12-19T05:30:00Z'); assert.doesNotMatch(d.snapshot().markets.BTCUSDc,/cuối tuần/);
  now=30000; assert.equal(d.snapshot().mt5Ok,null);
  d.offline(); assert.deepEqual(d.snapshot(),{mt5Ok:false,markets:{}});
  d.poll({EURUSDc:stale},'2026-12-19T05:30:00Z'); assert.equal(d.snapshot().mt5Ok,true);
});
test('7/8 BUY never reaches sizing; repeated incomplete HOLD stays visible; poll failure clears manual cache',async()=>{
  let down=false; const events=[];
  const runner=new ForexDeskRunner({symbols:[symbol],requiredAgents:FOREX_AGENT_NAMES,analyzeOnStart:true,
    mt5:{async callTool(name){if(down) throw new Error('test disconnect');assert.equal(name,'mt5_poll_state');return {symbols:{[symbol]:fresh}}}},
    budget:{check:()=>({allowed:true}),record:()=>{}},emit:e=>events.push(e),
    analyze:async()=>({answer:'FINAL_DECISION: {"symbol":"BTCUSDc","decision":"BUY","entry":5,"stop_loss":4}',agents:FOREX_AGENT_NAMES.slice(0,7),diagnostics:['fx-risk-challenger: capped:steps'],status:'completed',usage})});
  await runner.pollOnce();await runner.idle();assert.equal(runner.analyzeNow().started,true);await runner.idle();
  const signals=events.filter(e=>e.type==='signal').map(e=>e.signal);assert.equal(signals.length,2);
  for(const s of signals){assert.equal(s.final,'HOLD');assert.equal(s.riskEngine,null);assert.equal(s.volume,null);assert.match(s.reasons.join(),/capped:steps/);}
  down=true;await runner.pollOnce(); assert.equal(runner.analyzeNow().started,false);assert.ok(events.some(e=>e.type==='poll-failed'));
});
