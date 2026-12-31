import test from 'node:test';
import assert from 'node:assert/strict';
import { fullModelGate, fullModelPool, modelPositionGuard, selectAstraDefault, vilaoModelIds } from './desk-full-model.mjs';
import { dashboard } from './forex-web-fixture.mjs';

const initial = 'fixture/base', other = 'fixture/second';
const client = model => ({model});

test('ViLao discovery uses only the configured endpoint and returns unique model IDs, not provider metadata', async () => {
  const marker = crypto.randomUUID();
  const ids = await vilaoModelIds(marker, async (url, opts) => {
    assert.equal(url,'https://api.vilao.ai/v1/models');
    assert.equal(opts.redirect,'error');
    assert.ok(opts.headers.Authorization === 'Bearer '+marker);
    return Response.json({data:[{id:other,owner:marker},{id:other},{id:'model:free'},null,{id:'bad id'},{id:marker}]});
  });
  assert.deepEqual(ids,[other,'model:free']);
  await assert.rejects(vilaoModelIds(marker,async()=>new Response(null,{status:403})));
});

test('provider list alone grants choices, concurrent or failed refresh cannot select stale models', async () => {
  let load = async () => [other];
  const pool = fullModelPool(initial,undefined,client,()=>true,()=>load());
  assert.equal(pool.select(other,0),false);
  await pool.refresh(0);
  assert.deepEqual(pool.status().choices,[other]);
  assert.equal(pool.select(other,2),true);
  assert.equal(pool.select(initial,3),false);
  let reject;
  load = () => new Promise((_,fail)=>{reject=fail;});
  const pending = pool.refresh(3);
  assert.equal(await pool.refresh(4),false);
  assert.equal(pool.status().ready,false);
  reject(new Error('private upstream message'));
  await pending;
  assert.equal(pool.status().catalog,'failed');
  assert.deepEqual(pool.status().choices,[]);
  assert.equal(pool.client().model,other);
  assert.doesNotMatch(JSON.stringify(pool.status()),/private/);
});

test('optional launch filter cannot add an ID missing from ViLao', async () => {
  const pool = fullModelPool(initial,other,client,()=>true,async()=>[initial,'fixture/outside']);
  await pool.refresh(0);
  assert.deepEqual(pool.status().choices,[initial]);
  assert.equal(pool.select(other,2),false);
});

test('Astra default selects the exact discovered model only after a second position read', async () => {
  const astra = 'gpt-6.3-astra', events = [];
  const pool = fullModelPool(initial, undefined, client, () => true, async () => {
    events.push('catalog');
    return [astra];
  });
  await selectAstraDefault(pool, () => true, async () => {
    assert.equal(pool.client().model, initial);
    events.push('read');
  });
  assert.deepEqual(events, ['catalog','read']);
  assert.equal(pool.client().model, astra);
  assert.equal(pool.status().current, astra);
});

test('Astra default rejects existing locks before discovery and new exposure after discovery', async () => {
  let reason = 'positions', discoveries = 0;
  const gate = () => reason;
  const pool = fullModelPool(initial, undefined, client, gate, async () => {
    discoveries++;
    return ['gpt-6.3-astra'];
  });
  for (reason of ['positions','auto','management','limit','stale']) {
    await assert.rejects(selectAstraDefault(pool,gate,async()=>{}), /Astra blocked/);
  }
  assert.equal(discoveries,0);
  reason = true;
  await assert.rejects(selectAstraDefault(pool,gate,async()=>{reason='positions';}), /blocked: positions/);
  assert.equal(discoveries,1);
  assert.equal(pool.status().current,initial);
});

test('Astra default rejects missing, filtered, failed and changed catalogs without a fallback selection', async () => {
  const astra = 'gpt-6.3-astra', gate = () => true;
  for (const [extra, discover] of [
    [undefined, async()=>['jpt/'+astra]], [other, async()=>[astra]],
    [undefined, async()=>{ throw Error('unavailable'); }],
  ]) {
    const pool = fullModelPool(initial,extra,client,gate,discover);
    await assert.rejects(selectAstraDefault(pool,gate,async()=>{}), /blocked: catalog/);
    assert.equal(pool.client().model,initial);
  }
  const pool = fullModelPool(initial,undefined,client,gate,async()=>[astra]);
  await assert.rejects(selectAstraDefault(pool,gate,()=>pool.refresh(pool.status().revision)), /blocked: selection/);
  assert.equal(pool.client().model,initial);
});

test('Full mode keeps the default locked unless explicit alternatives are provided', () => {
  const pool = fullModelPool(initial, undefined, client, () => true);
  assert.equal(pool.status().ready,false);
  assert.equal(pool.select(other,0),false);
  assert.throws(() => fullModelPool(initial, 'invalid model', client, () => true));
  assert.throws(() => fullModelPool(initial, other, () => client(initial), () => true));
});

test('Full mode switches once when idle, without mutating an existing turn or replaying a stale selection', () => {
  let idle = false;
  const pool = fullModelPool(initial, other+','+initial, client, () => idle);
  const original = pool.client();
  assert.equal(pool.select(other,0),false);
  idle = true;
  assert.equal(pool.select('fixture/not-listed',0),false);
  assert.equal(pool.select(other,0),true);
  assert.equal(pool.select(initial,0),false);
  assert.equal(pool.client().model,other);
  assert.equal(original.model,initial);
  assert.deepEqual(pool.status(),{current:other,revision:1,choices:[initial,other],ready:true,catalog:'fixed'});
  assert.equal(pool.select(initial,1),true);
  assert.equal(pool.client(),original);
});

test('8795 rechecks each live lock on select, without ever starting a Desk', () => {
  const no = () => false, yes = () => true;
  const safe = {paused:true, analyzing:false, autoEntry:false, autoPositionManagement:false, emergencyStop:false,
    uncertain:false, stopping:false, writing:false, reviewTask:null, managing:no, locked:no, pending:no, limitFile:no,
    positions:[], checked:Date.now()};
  let snapshot = safe;
  const pool = fullModelPool(initial,other,client,()=>fullModelGate(snapshot));
  for (const [changes,reason] of [
    [{paused:false},'pause'], [{analyzing:true},'analysis'], [{autoEntry:true},'auto'],
    [{autoPositionManagement:true},'management'], [{emergencyStop:true},'emergency'], [{uncertain:true},'uncertain'],
    [{stopping:true},'stopping'], [{writing:true},'writing'], [{reviewTask:{}},'review'], [{managing:yes},'managing'],
    [{locked:yes},'orderLock'], [{pending:yes},'limit'], [{limitFile:yes},'limit'], [{positions:[{}]},'positions'],
    [{checked:0},'stale'], [{checked:Date.now()+60000},'stale'], [{checked:Date.now()-25001},'stale'],
  ]) {
    assert.equal(pool.status().ready,true);
    snapshot = {...safe,...changes};
    assert.equal(pool.select(other,0),false);
    assert.equal(pool.status().lockReason,reason);
    assert.equal(pool.client().model,initial);
    snapshot = safe;
  }
  assert.equal(pool.select(other,0),true);
});

test('a fill invalidates even an in-flight position read until a new snapshot confirms no exposure',()=>{
  const guard=modelPositionGuard(), no=()=>false;
  const snapshot={paused:true,analyzing:false,autoEntry:false,autoPositionManagement:false,emergencyStop:false,
    uncertain:false,stopping:false,writing:false,reviewTask:null,managing:no,locked:no,pending:no,limitFile:no,positions:[]};
  const pool=fullModelPool(initial,other,client,()=>fullModelGate({...snapshot,checked:guard.checked(Date.now())}));
  assert.equal(pool.status().ready,false);
  guard.confirm(guard.begin());
  assert.equal(pool.status().ready,true);
  const inFlight=guard.begin();
  guard.invalidate(); guard.confirm(inFlight);
  assert.equal(pool.select(other,0),false);
  assert.equal(pool.status().lockReason,'stale');
  snapshot.positions=[{}]; guard.confirm(guard.begin());
  assert.equal(pool.select(other,0),false);
  snapshot.positions=[]; guard.confirm(guard.begin());
  assert.equal(pool.select(other,0),true);
});

test('timed out catalog and selection requests resync once without replaying the POST',async()=>{
  for(const action of ['full-refresh','full-save']) {
    const d=dashboard((path,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('timeout')))));
    const state={liveSession:'fixture',markets:[],positions:[],signals:[],paused:true,analyzing:false,
      tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,
      fullModel:{current:initial,choices:[initial,other],ready:true,catalog:'loaded',revision:2}};
    await d.send(state);
    d.el('full-choice').value=other; d.el('full-choice').onchange();
    const pending=d.el(action).onclick();
    const [[timeout,ms]]=d.timers;
    assert.equal(ms,15000); timeout();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(d.el('full-save').disabled,true);
    assert.equal(d.requests.length,2);
    await d.send({...state,fullModel:{...state.fullModel,current:other,revision:3}});
    await pending;
    assert.equal(d.el('full-current').textContent,other);
    assert.equal(d.el('full-refresh').disabled,false);
    assert.equal(d.posts.length,1); assert.equal(d.timers.size,0);
  }
});

test('8795 displays one Full selector only and sends a single versioned change while paused', async () => {
  const d = dashboard();
  const fullModel = fullModelPool(initial,other,client,()=>true).status();
  const state = {liveSession:'fixture',markets:[],positions:[],signals:[],paused:false,analyzing:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,fullModel};
  await d.send(state);
  const select = d.el('full-choice'), save = d.el('full-save');
  assert.equal(d.el('mc-panel').hidden,true);
  assert.equal(d.el('full-panel').hidden,false);
  assert.equal(select.disabled,false);
  assert.match(d.el('full-note').textContent,/tạm dừng/);
  assert.equal(d.calls.includes('/api/model-config'),false);
  select.value = other; select.onchange();
  for (const [update,reason] of [
    [{paused:false},/tạm dừng/], [{analyzing:true},/phân tích/], [{autoTrade:true},/tự động/],
    [{autoPositionManagement:true},/tự quản/], [{emergencyStop:true},/khẩn cấp/], [{positions:[{}]},/vị thế/],
    [{fullModel:{...fullModel,ready:false}},/chưa xác nhận/],
    [{fullModel:{...fullModel,ready:false,lockReason:'limit'}},/LIMIT/],
    [{fullModel:{...fullModel,ready:false,lockReason:'stale'}},/25 giây/],
  ]) {
    d.tick(); await d.send({...state,paused:true,...update});
    assert.equal(select.disabled,false);
    assert.equal(select.value,other);
    assert.equal(d.el('full-current').textContent,initial);
    assert.match(d.el('full-note').textContent,reason);
    assert.equal(save.disabled,true);
    await save.onclick();
  }
  assert.deepEqual(d.posts,[]);
  d.tick(); await d.send({...state,paused:true});
  assert.equal(save.disabled,false);
  await save.onclick();
  assert.deepEqual(d.posts,[['/api/full-model',{model:other,revision:0}]]);
  d.tick(); await d.send({...state,paused:true,fullModel:{...fullModel,current:other,revision:1}});
  assert.equal(d.el('full-current').textContent, other);
  assert.equal(save.disabled,true);
  d.tick(); await d.send(state);
  assert.equal(d.el('full-current').textContent,other);
  assert.equal(save.disabled,true);
  d.tick(); d.requests.at(-1).reject(Error('offline'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(d.el('full-panel').hidden,true);
  assert.equal(d.el('full-current').textContent,'');
  assert.equal(select.disabled,true);
  assert.equal(save.disabled,true);
});

test('ViLao discovery is explicit and the UI sends only the catalog revision', async () => {
  const d = dashboard();
  const pool = fullModelPool(initial,undefined,client,()=>true,async()=>[other]);
  const state = {liveSession:'fixture',markets:[],positions:[],signals:[],paused:true,analyzing:false,
    tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false};
  await d.send({...state,fullModel:pool.status()});
  assert.deepEqual(d.posts,[]);
  assert.equal(d.el('full-choice').disabled,true);
  await d.el('full-refresh').onclick();
  assert.deepEqual(d.posts,[['/api/full-model/refresh',{revision:0}]]);
  await pool.refresh(0);
  d.tick(); await d.send({...state,fullModel:pool.status()});
  assert.match(d.el('full-choice').textContent,/fixture\/second/);
  assert.equal(d.el('full-save').disabled,true);
  d.el('full-choice').value = other;
  d.el('full-choice').onchange();
  assert.equal(d.el('full-save').disabled,false);
});

test('standard Desk bulk fills Main and eight specialists without saving implicitly', async () => {
  const d = dashboard();
  await d.send({markets:[],positions:[],signals:[],paused:true,tradingEnabled:false,autoTrade:false,
    autoPositionManagement:false,emergencyStop:false});
  const wrap = d.el('mc-models');
  const fields = Array.from(wrap.textContent.matchAll(/data-agent="([^"]+)"/g), m => ({name:m[1],value:''}));
  assert.equal(new Set(fields.map(f => f.name)).size,9);
  wrap.querySelectorAll = () => fields;
  d.el('mc-full').value = other;
  d.el('mc-fill').onclick();
  assert.ok(fields.every(f => f.value === other));
  assert.deepEqual(d.posts,[]);
});

test('catalog refreshes itself shortly before the 10-minute expiry', async () => {
  let loads = 0;
  const events = [];
  const pool = fullModelPool(initial, undefined, client, () => true,
    async () => { loads++; return [other]; }, event => events.push(event));
  await pool.refresh(0);
  assert.equal(pool.status().catalog, 'loaded');
  assert.equal(pool.maybeRefresh(Date.now() + 60_000), false);
  assert.equal(loads, 1);
  assert.equal(pool.maybeRefresh(Date.now() + 9 * 60_000), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(loads, 2);
  assert.equal(pool.status().catalog, 'loaded');
  assert.deepEqual(pool.status().choices, [other]);
  assert.deepEqual(events, ['catalog-refreshed', 'catalog-refreshed']);
});
