import assert from 'node:assert/strict';
import test from 'node:test';
import { dashboard, flush } from './forex-web-fixture.mjs';

const live = {
  liveSession: 'fixture', managementAvailable: true, paused: false, tradingEnabled: true,
  autoTrade: true, autoPositionManagement: true, emergencyStop: false,
  markets: [{symbol: 'TEST', running: false, completed: 8, total: 8}],
  positions: [{symbol: 'TEST'}], signals: [{symbol: 'TEST', final: 'HOLD'}],
  worker: {lastPollAt: new Date().toISOString(), pollSeconds: 10, events: ['test event']},
};

test('capital warnings are display-only and disappear on stale or disconnected state',async()=>{
  const d=dashboard(), text=()=>d.el('capital-status').textContent;
  const capital={dayPct:-3,weekPct:-6,drawdownPct:10,losses:3,riskPct:0.5,
    milestone:{symbol:'BTCUSDc',r:2,one:110,two:120}};
  await d.send({...live,capital});
  for (const part of ['Cảnh báo','lỗ ngày','lỗ tuần','giảm từ đỉnh','3 lệnh thua','BTCUSDc','+2R: 120']) assert.ok(text().includes(part),part);
  d.tick();await d.send({...live,capital:null});assert.equal(text(),'Chưa đủ dữ liệu');
  d.tick();await d.send({...live,capital});d.tick();d.requests.at(-1).reject(new Error('offline'));await flush();
  assert.equal(text(),'Chưa đủ dữ liệu');assert.deepEqual(d.posts,[]);
});
test('unknown capital values never display zero risk or a clean bill of health',async()=>{
  const d=dashboard();await d.send({...live,capital:{dayPct:null,weekPct:null,losses:null,riskPct:null}});
  const text=d.el('capital-status').textContent;
  assert.match(text,/Chưa đủ dữ liệu/);assert.doesNotMatch(text,/0\.00%|Cảnh báo|an toàn/i);assert.deepEqual(d.posts,[]);
});

test('market row distinguishes the H1 bar from start time and hides stale estimates', async () => {
  const d=dashboard(), close=Math.floor(Date.now()/3600000)*3600000;
  const market={...live.markets[0],analyzedH1Close:new Date(close).toISOString(),
    startedAt:new Date(close+12000).toISOString(),nextH1Close:new Date(close+7200000).toISOString()};
  const status=()=>d.el('market-list').children[0].children[1].children.map(c=>c.textContent).join(' ');
  await d.send({...live,markets:[market]});
  assert.match(status(),/H1 .*–.*Bắt đầu .*H1 dự kiến đóng/);
  d.tick();await d.send({...live,markets:[{...market,nextH1Close:market.analyzedH1Close}]});
  assert.match(status(),/Chờ MT5 xác nhận/);
  d.tick();await d.send({...live,markets:[{...market,dataIssue:'DATA_HOLD'}]});
  assert.doesNotMatch(status(),/dự kiến đóng|Chờ MT5 xác nhận/);
  assert.deepEqual(d.posts,[]);
});

test('lost connection hides stale results, locks actions and recovers without automatic POSTs', async () => {
  const d = dashboard();
  await d.send(live);
  assert.match(d.el('positions-list').textContent, /TEST/);
  assert.match(d.el('signals').textContent, /TEST/);
  d.tick();
  d.requests.at(-1).reject(new Error('offline'));
  await flush();
  assert.match(d.el('conn').textContent, /Mất kết nối.*Cập nhật cuối/);
  for (const id of ['positions-list', 'signals', 'worker', 'log']) {
    assert.doesNotMatch(d.el(id).textContent, /TEST|Đang chạy|test event/);
  }
  for (const id of ['auto', 'auto-pm', 'toggle', 'analyze-now']) assert.equal(d.el(id).disabled, true, id);
  assert.equal(d.el('market-list').children.length, 0);
  d.tick();
  await d.send(live);
  assert.match(d.el('conn').textContent, /1\/1/);
  for (const id of ['auto', 'auto-pm', 'toggle', 'analyze-now']) assert.equal(d.el(id).disabled, false, id);
  assert.deepEqual(d.posts, []);
});

test('show rejection and negative net R, rank positive net R only, never substitute gross R', async () => {
  const d = dashboard();
  const s = { symbol: 'SIM', at: new Date().toISOString(), final: 'BUY', ai: {entry: 10, take_profit: [15]},
    riskEngine: { approved: true, stressed_stop_price: 9 } };
  const quality = { regimes: {H4: 'TRENDING_UP', H1: 'VOLATILE', M15: 'RANGING'},
    breaks: {H1: 'NONE', M15: 'FAILED_UP'}, flags: ['<test>'], netR: 1.25 };
  await d.send({ ...live, signals: [{...s, quality}, {...s, symbol: 'NEG', quality: {...quality, netR: -0.5}},
    {...s, symbol: 'OLD'}, {...s, symbol: 'NONE', quality: {...quality, netR: null}}] });
  assert.match(d.el('signals').textContent, /H4: tăng.*H1: biến động mạnh.*M15: đi ngang, phá đỉnh giả.*&lt;test&gt;.*-0.50/);
  assert.match(d.el('comparison').textContent, /SIM · BUY · 1\.25R/);
  assert.doesNotMatch(d.el('comparison').textContent, /NEG|OLD|NONE|5\.00R/);
  assert.deepEqual(d.posts, []);
});

test('specialist receipts, usage and frame matrix clear on disconnect without clearing offline research', async () => {
  const d=dashboard();
  const usage={runs:2,inputTokens:110,outputTokens:20,day:'2026-01-05',cost:null,limits:{currency:'USD',maxRunsPerDay:null,maxTokensPerDay:900}};
  const q={regimes:{H4:'TRENDING_UP',H1:'RANGING',M15:'VOLATILE'},breaks:{H1:'NONE',M15:'FAILED_UP'},netR:1.55,flags:[]};
  await d.send({...live,worker:{...live.worker,usage},markets:[{symbol:'SIM',running:true,completed:1,total:8,completedAgents:['fx-trend-analyst']}],
    signals:[{symbol:'SIM',at:new Date().toISOString(),final:'BUY',quality:q}]});
  assert.match(d.el('team').textContent,/SIM.*Đang xử lý.*✓ Xong.*Chờ/);
  assert.match(d.el('usage').textContent,/Không giới hạn.*110 \/ 20.*130.*900.*Chưa có giá/);
  assert.match(d.el('frames').textContent,/SIM.*tăng.*đi ngang.*phá đỉnh giả.*1.55/);
  d.el('report-view').textContent='offline';
  d.tick(); d.requests.at(-1).reject(Error('offline')); await flush();
  for(const id of ['team','usage','frames']) assert.doesNotMatch(d.el(id).textContent,/SIM|110|✓ Xong/);
  assert.equal(d.el('report-view').textContent,'offline');
});

test('Main shows the completed result while post-analysis processing is still running',async()=>{
  const d=dashboard();
  await d.send({...live,markets:[{symbol:'ONE',running:true,completed:8,total:8,result:{at:new Date().toISOString(),displayStatus:'BUY'}}]});
  assert.match(d.el('team').textContent,/ONE.*BUY/);
  assert.doesNotMatch(d.el('team').textContent,/Tổng hợp/);
});

test('timing and tokens are per turn; unknown values stay blank and stable polls preserve details',async()=>{
  const d=dashboard(), startedAt='2026-01-05T00:00:00Z';
  const markets=[{symbol:'ONE',startedAt,result:{at:'2026-01-05T00:00:12.500Z',displayStatus:'HOLD'},usage:{inputTokens:150,outputTokens:0}},
    {symbol:'TWO',startedAt,result:{at:'2026-01-04T23:59:59Z',displayStatus:'HOLD'},usage:{inputTokens:-1}}];
  const state={...live,markets,signals:[{symbol:'ONE',cycle_id:'a',final:'HOLD'}]};
  await d.send(state);
  assert.match(d.el('team').textContent,/ONE.*12\.5 s.*150 \/ 0.*TWO.*—.*— \/ —/);
  for(const id of ['team','signals','log']) d.el(id).append('preserved');
  d.tick(); await d.send(state);
  for(const id of ['team','signals','log']) assert.deepEqual(d.el(id).children,['preserved']);
  d.tick(); await d.send({...state,signals:[],markets:[]});
  assert.doesNotMatch(d.el('team').textContent,/ONE/);
  assert.doesNotMatch(d.el('signals').textContent,/ONE/);
  assert.deepEqual(d.posts,[]);
});

test('local report shows independent and holdout results; a stale read cannot restore closed data',async()=>{
  const d=dashboard(); await d.send(live);
  const m={count:20,winRate:0.6,netR:3.5,maxDrawdownR:2,profitFactor:1.4};
  const report={scope:'OFFLINE_SIGNAL_REPLAY_NOT_EXECUTIONS',baseline:m,clearBreakout:m,aligned:m,thresholds:[1,1.5,2].map(minNetR=>({...m,minNetR})),
    learning:{scope:'INDEPENDENT_SIGNALS_INCLUDING_OVERLAP',bySymbol:{SIM:{...m,missed:0,unknown:1,overlap:2}}},
    strategy:{scope:'OFFLINE_REVIEW_ONLY',splitUtc:'2026-07-01T00:00:00Z',bySymbol:{SIM:{status:'REVIEW_ONLY',frozenMinNetR:1.5,test:{baseline:m,selected:m}}}}};
  const input=d.el('report-file');
  async function load(text,size=1024){input.files=[{text,size}];await input.onchange();}
  await load(async()=>JSON.stringify(report));
  assert.match(d.el('report-view').textContent,/Danh mục.*60.0%.*Từng mã.*SIM.*Ngoài mẫu.*Chỉ xem xét/);
  let done;
  const pending=load(()=>new Promise(resolve=>{done=resolve;}));
  d.el('report-reset').onclick(); done(JSON.stringify(report)); await pending;
  assert.equal(d.el('report-view').textContent,'');
  await load(async()=>JSON.stringify({...report,scope:'OTHER'}));
  assert.match(d.el('report-note').textContent,/không hợp lệ/);
  await load(async()=>'',17*1024*1024);
  assert.match(d.el('report-note').textContent,/16 MiB/);
  assert.equal(d.requests.length,1); assert.deepEqual(d.posts,[]);
});

test('report detail pages observations, filters unknown, resets page and clears on reset or invalid detail', async () => {
  const d = dashboard(); await d.send(live);
  const m = {count:20,winRate:0.6,netR:3.5,maxDrawdownR:2,profitFactor:1.4};
  const at = i => new Date(Date.UTC(2026, 6, 1, 0, i*15)).toISOString();
  const observations = Array.from({length:21}, (_, i) => {
    const unknown = i === 3 || i === 5;
    return {symbol:'SIM', at:at(i), decision:'BUY', order_type:'LIMIT',
      selection:i % 7 === 6 ? 'overlap' : 'selected',
      classification:unknown ? 'unknown' : 'win', reason:unknown ? 'missingBars' : 'target',
      r:unknown ? null : 1.5, resolvedAt:unknown ? null : new Date(Date.parse(at(i)) + 3600000).toISOString(),
      plannedNetR:1.5};
  });
  const learning = {scope:'INDEPENDENT_SIGNALS_INCLUDING_OVERLAP',
    bySymbol:{SIM:{count:19,winRate:1,netR:28.5,maxDrawdownR:0,profitFactor:null,missed:0,unknown:2,overlap:3}},
    observations};
  const report = {scope:'OFFLINE_SIGNAL_REPLAY_NOT_EXECUTIONS',baseline:m,clearBreakout:m,aligned:m,
    thresholds:[1,1.5,2].map(minNetR=>({...m,minNetR})), learning,
    strategy:{scope:'OFFLINE_REVIEW_ONLY',splitUtc:'2026-07-01T00:00:00Z',bySymbol:{SIM:{status:'REVIEW_ONLY',frozenMinNetR:1.5,test:{baseline:m,selected:m}}}}};
  const input = d.el('report-file');
  const load = async data => { input.files = [{text: async () => JSON.stringify(data), size: 4096}]; await input.onchange(); };
  const rows = d.el('report-rows');
  const rowCount = () => {
    const html = rows.textContent;
    return Math.max((html.match(/<tr[\s>]/g) || []).length - (html.includes('<thead>') ? 1 : 0),
      (html.match(/<th scope="row">/g) || []).length);
  };
  const scored = observations.map((r,i) => ({...r,
    regimes:Object.fromEntries(['H4','H1','M15'].map(k=>[k,i===1?'RANGING':'TRENDING_UP'])),
    breaks:{H1:i===0?'UNAVAILABLE':i===1?'DOWN':'NONE',M15:'DOWN'},breakout:i===0?'unknown':'clear',
    score:i===0 ? null : i===1
    ? {version:1,total:30,reward:30,trend:0,confirmation:0}
    : {version:1,total:75,reward:30,trend:40,confirmation:5}}));
  const withScores = observations => ({...report, learning:{...learning,observations}});
  await load(withScores(scored));
  assert.match(d.el('report-view').textContent,/75–100<\/th><td>19<\/td><td>17<\/td><td>100\.0%<\/td><td>1\.50/);
  assert.match(rows.textContent,/75\/100.*30 \+ 40 \+ 5/);
  const band = d.el('report-score');
  for (const [value,count] of [['low',1],['mid',0],['high',19],['missing',1]]) {
    band.value=value; band.onchange(); assert.equal(rowCount(),count);
  }
  d.el('report-unfilter').onclick();
  assert.equal(rowCount(),20);
  for (const bad of [{version:1,total:100,reward:40,trend:40,confirmation:20},null,{...scored[1].score,total:31},{...scored[1].score,version:2},undefined]) {
    await load(withScores([scored[0],{...scored[1],score:bad}]));
    assert.match(d.el('report-note').textContent,/không hợp lệ/);
    assert.equal(rows.textContent,'');
  }
  await load(report);
  assert.equal(d.el('report-score-label').hidden,true);
  assert.doesNotMatch(d.el('report-view').textContent,/Điểm tín hiệu/);
  assert.equal(rowCount(), 20);
  assert.equal((rows.textContent.match(/Thiếu nến/g) || []).length, 2);
  await d.el('report-next').onclick();
  assert.equal(rowCount(), 1);
  assert.doesNotMatch(rows.textContent, /Thiếu nến/);
  d.el('report-result').value = 'unknown';
  await d.el('report-result').onchange();
  assert.equal(rowCount(), 2);
  assert.equal((rows.textContent.match(/Thiếu nến/g) || []).length, 2);
  d.el('report-reset').onclick();
  assert.equal(rows.textContent, '');
  assert.equal(d.el('report-view').textContent, '');
  await load({...report, learning:{...learning, observations:[{...observations[0], at:'not-a-date', classification:'bogus', r:'x', plannedNetR:null}]}});
  assert.match(d.el('report-note').textContent, /không hợp lệ/);
  assert.equal(rows.textContent, '');
  assert.equal(d.el('report-view').textContent, '');
  assert.equal(d.requests.length, 1); assert.deepEqual(d.posts, []);
});

test('hung polls cannot accumulate and timeout releases the next refresh', async () => {
  const d = dashboard();
  d.tick(); d.tick();
  assert.equal(d.requests.length, 1);
  const [[timeout, ms]] = d.timers;
  assert.ok(ms > 0 && ms <= 10000);
  timeout();
  await flush();
  assert.equal(d.requests[0].signal.aborted, true);
  assert.match(d.el('conn').textContent, /Mất kết nối/);
  d.tick();
  await d.send(live);
  assert.match(d.el('conn').textContent, /1\/1/);
  assert.equal(d.timers.size, 0);
});

test('malformed state after an active emergency stop cannot cause an unlock', async () => {
  const d = dashboard();
  await d.send({...live, emergencyStop: true});
  d.tick();
  await d.send({...live, emergencyStop: undefined});
  assert.match(d.el('conn').textContent, /Mất kết nối/);
  assert.equal(d.el('estop').disabled, false);
  await d.el('estop').onclick();
  assert.deepEqual(d.posts, [['/api/emergency-stop', {stop: true}]]);
});

test('an action supersedes a pending poll; its aborted request cannot undo the refresh', async () => {
  const d = dashboard();
  await d.send(live);
  d.tick();
  const old = d.requests.at(-1);
  await d.el('toggle').onclick();
  assert.equal(old.signal.aborted, true);
  await d.send({...live, paused: true});
  assert.match(d.el('mode').textContent, /TẠM DỪNG/);
  assert.equal(d.el('analyze-now').disabled, true);
  assert.deepEqual(d.posts, [['/api/toggle', {paused: true}]]);
});
