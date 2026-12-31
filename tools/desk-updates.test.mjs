// Offline: no live entrypoint, provider, terminal or broker. Web test uses a mock Desk on a random port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deskUpdates, readDeskPage } from './desk-updates.mjs';
import { dashboard, flush } from './forex-web-fixture.mjs';
import { shadowScanner } from './desk-scanner.mjs';
import { tradingSymbols } from './deepseek-profile.mjs';
const page=readDeskPage();
function fixture(){
  const s={page,gate:true,time:1000,rules:{minScore:70,minRewardRisk:1.5,maxCandidates:3,historyLimit:10}};
  const u=deskUpdates({page,gate:()=>s.gate,now:()=>s.time,readPage:()=>s.page,readRules:()=>s.rules});
  const act=kind=>u.action(kind,u.status().revision);
  return {s,u,act};
}

test('local check, exact revision, changed file and one-step restore',()=>{
  const {s,u,act}=fixture();const initial=u.status().current;
  act('check');assert.equal(u.status().message,'current');
  s.rules.minScore=88;act('check');assert.equal(u.action('apply',0),false);
  s.rules.minScore=89;assert.equal(act('apply'),false);assert.equal(u.status().message,'changed');
  act('check');assert.ok(act('apply'));assert.equal(u.rules().minScore,89);
  assert.equal(u.status().previous,initial);s.gate='locked';assert.equal(act('restore'),false);
  s.gate=true;assert.ok(act('restore'));assert.equal(u.status().current,initial);assert.equal(act('restore'),false);
});
test('invalid config or changes outside static presentation keep the active bundle',()=>{
  for(const delta of [{minScore:59},{minRewardRisk:1.19},{maxCandidates:4},{historyLimit:0},{other:true}]){
    const {s,u,act}=fixture();Object.assign(s.rules,delta);act('check');assert.equal(u.status().message,'invalid');assert.equal(act('apply'),false);
  }
  for (const change of [page.replace('id="estop"','id="changed"'),page.replace('function renderShadow','function other'),page.replace('<style>','<style>@import "other";')]){
    const {s,u,act}=fixture();s.page=change;act('check');assert.equal(u.status().message,'invalid');assert.equal(u.page(),page);
  }
});
test('queued changes wait, cancel, expire and respect new hard locks',()=>{
  for (const mode of ['cancel','expire','lock','apply']) {
    const {s,u,act}=fixture();s.rules.minScore=90;s.gate='analysis';act('check');assert.equal(act('apply'),false);assert.ok(act('queue'));
    s.gate='scanner';u.tick();assert.equal(u.rules().minScore,70);assert.ok(u.status().queued);
    if(mode==='cancel') assert.ok(act('cancel'));
    if(mode==='expire') s.time+=900000;
    s.gate=mode==='lock'?'locked':true;u.tick();assert.equal(u.status().queued,false);
    assert.equal(u.rules().minScore,mode==='apply'?90:70);
  }
});
test('scanner applies filters between reads and preserves previous observations',async t=>{
  const root=mkdtempSync(join(tmpdir(),'desk-settings-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {u,s,act}=fixture();const hour=3600000;let at=10*hour;
  const scanner=shadowScanner({file:join(root,'journal.json'),allowed:()=>true,now:()=>at,settings:u.rules,
    markets:()=>tradingSymbols.map(symbol=>({symbol,running:false,failed:false,dataIssue:null,feeIssue:null,total:8,completed:8,
      analyzedH1Close:new Date(at).toISOString(),result:{displayStatus:'HOLD',final:'HOLD',duplicate:false,at:new Date(at).toISOString()}})),
    read:async()=>({at,valid:1,quotes:{},rows:[{symbol:'AUDJPYc',entry:100,fee:.01,side:1,score:80,rr:2}]})});
  const job=scanner.poll();assert.ok(scanner.isBusy());await job;assert.equal(scanner.isBusy(),false);
  assert.equal(scanner.view().status,'WATCH');s.rules.minScore=90;act('check');act('apply');
  at+=hour;await scanner.poll();assert.equal(scanner.view().status,'HOLD');assert.equal(scanner.view().history.length,1);
  assert.equal(scanner.view().attemptCount,2);
});
test('panel hides when disconnected and posts only the selected update action',async()=>{
  const {s,u}=fixture();s.rules.minScore=90;
  const d=dashboard((path,opts)=>{const {action,revision}=JSON.parse(opts.body);assert.ok(u.action(action,revision));return {ok:true,json:async()=>u.status()};});
  await d.send({liveSession:'fixture',markets:[],positions:[],signals:[],paused:false,tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false,updates:u.status()});
  assert.equal(d.el('desk-updates').hidden,false);await d.el('update-check').onclick();assert.equal(d.el('update-apply').disabled,false);
  await d.el('update-apply').onclick();await d.el('update-restore').onclick();assert.equal(u.rules().minScore,70);
  assert.deepEqual(d.posts.map(([path,b])=>[path,b.action]),['check','apply','restore'].map(a=>['/api/updates',a]));
  d.tick();d.requests.at(-1).reject(Error());await flush();assert.equal(d.el('desk-updates').hidden,true);
});

test('mock web server serves updated page and enforces session, JSON and revision',async t=>{
  const {deskPage,startWebServer}=await import('../.forex-desk/deepseek-live-build/forex/web.js');
  assert.equal(deskPage,page);const {s,u}=fixture();s.page=page.replace('<title>','<title>Updated ');
  const web=startWebServer({port:0,live:{session:'fixture',updates:u,status:()=>'',blocked:()=>false},
    runner:{analysisStatus:()=>[]},positions:()=>[],signals:()=>[],controller:{snapshot:()=>({})},queue:{snapshot:()=>({})}},()=>{});
  t.after(()=>web.close());await once(web.server,'listening');const port=web.server.address().port;
  const call=(path,body,session='fixture')=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method:body?'POST':'GET',headers:{host:'localhost:8795',origin:'http://localhost:8795','x-desk-session':session,'content-type':'application/json'}},res=>{
      let text='';res.setEncoding('utf8');res.on('data',v=>text+=v);res.on('end',()=>resolve({code:res.statusCode,text}));
    });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  const check={action:'check',revision:0};assert.equal((await call('/api/updates',check,'wrong')).code,403);
  assert.equal((await call('/api/updates',{...check,extra:true})).code,400);
  assert.equal((await call('/api/updates',check)).code,200);assert.equal((await call('/api/updates',check)).code,409);
  assert.equal((await call('/api/updates',{action:'apply',revision:1})).code,200);
  assert.equal((await call('/')).text,s.page);assert.equal(JSON.parse((await call('/api/state')).text).updates.message,'reload');
  assert.equal((await call('/api/updates',{action:'restore',revision:2})).code,200);assert.equal((await call('/')).text,page);
});
