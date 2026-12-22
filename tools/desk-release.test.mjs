// Offline: synthetic bundles and a mock Desk on a random port only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bundleFrom,releaseQueue,releaseStore,updateGate} from './desk-release.mjs';
import {deskUpdates,readDeskPage} from './desk-updates.mjs';
import {dashboard} from './forex-web-fixture.mjs';
import {spawnSync} from 'node:child_process';
const nonce='a'.repeat(32);
test('restart exits promptly with a lingering handle only after a successful handoff',()=>{
  const url=JSON.stringify(new URL('./desk-release.mjs',import.meta.url).href);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {finishHandoff} from ${url};
    import assert from 'node:assert/strict';
    let writes=0;
    const boot={handoff:()=>{writes++;}};
    await finishHandoff(boot,null,()=>true);
    await assert.rejects(finishHandoff(boot,{},()=>false),/not confirmed/);
    await assert.rejects(finishHandoff({handoff(){throw Error('not written')}},{},()=>true),/not written/);
    assert.equal(writes,0);
    setInterval(()=>{},1000);
    process.on('exit',()=>{if(writes!==1) process.exitCode=1;});
    await finishHandoff(boot,{},()=>true);
  `],{timeout:14000,encoding:'utf8'});
  assert.ifError(child.error);assert.equal(child.status,75,child.stderr);
});
test('hard locks override queueable work; require fresh confirmed flat exposure and both switches OFF',()=>{
  const flags={autoEntry:false,autoPositionManagement:false,emergencyStop:false};
  const input={flags,checked:1000,now:26000,positions:[],locked:false,analyzing:false,scanning:false};
  assert.equal(updateGate(input),true);
  for(const delta of [{checked:0},{checked:999},{checked:26001},{positions:[{}]},{positions:null},{locked:true},
    {flags:{}},...Object.keys(flags).map(key=>({flags:{...flags,[key]:true}}))]) {
    assert.equal(updateGate({...input,analyzing:true,...delta}),'locked');
  }
  assert.equal(updateGate({...input,analyzing:true}),'analysis');
  assert.equal(updateGate({...input,scanning:true}),'scanner');
});
test('V1 and V2 queues exclude each other in either order',t=>{
  const {store,current}=fixture(t);
  const page=readDeskPage();
  const hot=deskUpdates({page,gate:()=>release.queued()?'locked':'analysis',readPage:()=>page.replace('<title>','<title>New ')});
  const release=releaseQueue({store,current,gate:()=>hot.status().queued?'locked':'analysis'});
  const action=(q,kind)=>q.action(kind,q.status().revision);
  action(hot,'check');action(release,'check');assert.ok(action(hot,'queue'));
  assert.equal(action(release,'install'),false);action(hot,'cancel');
  assert.ok(action(release,'install'));action(hot,'check');assert.equal(action(hot,'queue'),false);
});
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'desk-v2-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const store=releaseStore(root);
  function stage(name){
    const tmp=mkdtempSync(join(root,'b-'));
    for(const f of ['desk-runner.js','web.js']) writeFileSync(join(tmp,f),name+f);
    const {id}=bundleFrom(tmp);writeFileSync(join(tmp,'tested'),id);renameSync(tmp,join(root,id));store.stage(id);return id;
  }
  const current=stage('one');store.open().commit();const id=stage('two');
  const state={gate:true,now:1000};
  const queue=releaseQueue({store,current,gate:()=>state.gate,now:()=>state.now});
  const act=kind=>queue.action(kind,queue.status().revision);
  return {root,store,current,id,queue,act,stage,state};
}
test('Optional TP release covers the entry module, with rollback and tamper rejection',t=>{
  const {root,store,current}=fixture(t);
  const dir=mkdtempSync(join(root,'entry-'));
  for(const name of ['desk-runner.js','web.js','catalog.js','desk-review.js','auto-entry.js'])writeFileSync(join(dir,name),name);
  const {id}=bundleFrom(dir,'v332');
  assert.notEqual(id,bundleFrom(dir,true).id);
  writeFileSync(join(dir,'tested'),id);renameSync(dir,join(root,id));store.stage(id);
  store.selectOffline(current,id);
  const boot=store.open(undefined,Date.now(),true);assert.equal(boot.bundle.source[4],'auto-entry.js');
  boot.commit();assert.equal(store.active().previous,current);
  store.handoff(nonce,id,'restore',current);store.open(nonce).commit();assert.equal(store.active().current,current);
  writeFileSync(join(root,id,'auto-entry.js'),'changed');assert.throws(()=>store.get(id));
});

test('Smart Update: one offline attempt, V2 fallback, verified V3 commit and tamper rejection',t=>{
  const {root,store,current,id}=fixture(t);
  assert.throws(()=>store.selectOffline(current,id));
  const dir=mkdtempSync(join(root,'smart-'));
  for(const name of ['desk-runner.js','web.js','catalog.js','desk-review.js'])writeFileSync(join(dir,name),name);
  const smart=bundleFrom(dir,true).id;
  writeFileSync(join(dir,'tested'),smart);renameSync(dir,join(root,smart));store.stage(smart);
  const start=()=>store.open(undefined,Date.now(),true);
  store.selectOffline(current,smart);assert.throws(()=>store.selectOffline(current,smart));
  assert.equal(store.open().bundle.id,current);
  assert.equal(start().changing,true);assert.equal(start().bundle.id,current);
  store.selectOffline(current,smart);const next=start();assert.equal(next.bundle.source.length,4);
  assert.equal(store.active().current,current);next.commit();assert.deepEqual(store.active(),{current:smart,previous:current});
  store.handoff(nonce,smart,'restore',current);store.open(nonce).commit();assert.equal(store.active().current,current);
  writeFileSync(join(root,smart,'catalog.js'),'oops');assert.throws(()=>store.get(smart));
});
test('approved handoff is one use, commits only on verified startup, restores exactly one prior bundle',t=>{
  const {store,current,id,queue,act}=fixture(t);
  assert.equal(act('install'),false);assert.ok(act('check'));assert.ok(act('install'));
  const ticket=queue.tick();assert.deepEqual(ticket,{kind:'install',id});assert.equal(queue.tick(),null);
  store.handoff(nonce,current,ticket.kind,ticket.id);
  const next=store.open(nonce);assert.equal(next.bundle.id,id);assert.throws(()=>store.open(nonce));
  assert.equal(store.open().bundle.id,current);next.commit();assert.deepEqual(store.active(),{current:id,previous:current});
  const q=releaseQueue({store,current:id,gate:()=>true});assert.ok(q.action('check',0));assert.ok(q.action('restore',1));
  const back=q.tick();store.handoff(nonce,id,back.kind,back.id);store.open(nonce).commit();assert.equal(store.active().current,current);
});
test('unconfirmed changes, expired handoffs and altered bundles do not switch versions',t=>{
  const {store,root,current,id,stage,queue,act}=fixture(t);
  assert.throws(()=>store.get('invalid'));assert.throws(()=>store.handoff(nonce,current,'install',current));
  store.handoff(nonce,current,'install',id,1000);assert.throws(()=>store.open(nonce,31001));
  act('check');act('install');stage('other');assert.equal(queue.tick(),null);assert.equal(queue.status().message,'invalid');
  store.stage(id);act('check');act('install');writeFileSync(join(root,id,'web.js'),'changed');
  assert.equal(queue.tick(),null);assert.equal(queue.status().message,'invalid');assert.equal(store.active().current,current);
});
for(const mode of ['cancel','timeout','locked','idle']) test('V2 queue: '+mode,t=>{
  const {state,queue,act,id}=fixture(t);
  assert.ok(act('check'));assert.equal(queue.action('install',0),false);
  state.gate='locked';assert.equal(act('install'),false);
  state.gate='analysis';assert.ok(act('install'));assert.equal(queue.tick(),null);
  state.gate='scanner';assert.equal(queue.tick(),null);assert.ok(queue.queued());
  if(mode==='cancel') assert.ok(act('cancel'));
  if(mode==='timeout') state.now+=900000;
  state.gate=mode==='locked'?'locked':true;
  assert.deepEqual(queue.tick(),mode==='idle'?{kind:'install',id}:null);assert.equal(queue.queued(),false);
});
test('V2 panel uses revision only, shows pending and permits cancellation',async t=>{
  const {queue}=fixture(t);
  const d=dashboard((path,opts)=>{const body=JSON.parse(opts.body);assert.equal(path,'/api/release');
    assert.deepEqual(Object.keys(body),['action','revision']);assert.ok(queue.action(body.action,body.revision));
    return {ok:true,json:async()=>queue.status()};});
  await d.send({liveSession:'fixture',markets:[],positions:[],signals:[],paused:false,tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,updates:{},release:queue.status()});
  assert.equal(d.el('release-panel').hidden,false);assert.equal(d.el('release-install').disabled,true);
  await d.el('release-check').onclick();await d.el('release-install').onclick();assert.ok(queue.queued());
  await d.el('release-cancel').onclick();assert.equal(queue.queued(),false);
});
test('V2 local API requires the current session, strict action and revision; emergency stop cancels',async t=>{
  const {queue}=fixture(t);
  const {startWebServer}=await import('../.forex-desk/deepseek-live-build/forex/web.js');
  const web=startWebServer({port:0,live:{session:'fixture',status:()=>'',blocked:()=>false,release:queue},
    runner:{analysisStatus:()=>[]},positions:()=>[],signals:()=>[],controller:{snapshot:()=>({}),setEmergencyStop:on=>on},queue:{clear(){},snapshot:()=>({})}},()=>{});
  t.after(()=>web.close());await once(web.server,'listening');
  const post=(body,session='fixture',path='/api/release')=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:web.server.address().port,path,method:'POST',headers:{host:'localhost:8795',origin:'http://localhost:8795','x-desk-session':session,'content-type':'application/json'}},res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject);req.end(JSON.stringify(body));
  });
  const check={action:'check',revision:0};assert.equal(await post(check,'wrong'),403);
  assert.equal(await post({...check,path:'other'}),400);assert.equal(await post({...check,action:'other'}),400);
  assert.equal(await post(check),200);assert.equal(await post(check),409);
  assert.equal(await post({action:'install',revision:1}),200);assert.equal(await post({auto:true},'fixture','/api/auto-trade'),409);
  assert.equal(await post({stop:true},'fixture','/api/emergency-stop'),200);assert.equal(queue.queued(),false);
});
