// Offline: scripted client and fake stdin/stdout only. Never import the launcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {positionJournal,management,manualReview} from './deepseek-management.mjs';
import {FOREX_AGENT_NAMES} from '../.forex-desk/deepseek-live-build/forex/catalog.js';
import {dashboard} from './forex-web-fixture.mjs';
import {deskAnalyzer,livePort} from './deepseek-live.mjs';
import {contextFixture,snapshotFixture} from './forex-context-fixture.mjs';
import {AutoTradingController} from '../.forex-desk/deepseek-live-build/forex/auto-controller.js';

test('Manual M15 advice is opt-in, revocable, session-bound and never an execution',async()=>{
  for (const variant of ['SL 10.4','SL 11.1','SL 9.5','TP 8','CLOSE','revoke','changed','stale']) {
    const symbol='XAUUSDc', row={ticket:731,identifier:728,magic:0,symbol,direction:'SELL',open_price:10.3,
      current_price:10.01,volume:0.1,stop_loss:11,take_profit:9,risk_known:true};
    let now=Date.UTC(2026,0,5,12,10), turns=0;
    const calls=[];
    const review=manualReview({symbols:[symbol],blocked:()=>false,now:()=>now,budget:{check:()=>({allowed:true}),record(){}},
      mt5:{async callTool(name){calls.push(name);
        if(name==='mt5_get_market_context')return contextFixture(symbol,now);
        if(name==='mt5_get_open_positions')return {positions:[variant==='changed'?{...row,identifier:49}:row],count:1,account_currency:'VNC'};
        if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol,now-(variant==='stale'?40000:0));
        throw Error('unexpected');}},
      async analyze(task){
        turns++; const token=/MARKER: ([a-f0-9-]+) HOLD/.exec(task)[1];
        if(variant==='revoke')review.action(row.ticket,review.view().revision,false);
        const choice=variant==='SL 10.4'||/^[a-z]/.test(variant)?'SL 10.4':variant;
        return {agents:FOREX_AGENT_NAMES,status:'completed',usage:{},traderReport:`PLAN: ${token} ${choice}`,
          challenger:{run:'test',report:`APPROVE: ${token} ${choice}`},answer:`DECISION: ${token} ${choice}`};
      }});
    review.poll([row]);assert.equal(turns,0);const v=review.view();assert.equal(v.selected,false);
    assert.equal(review.action(999,v.revision,true),false);assert.ok(review.action(row.ticket,v.revision,true));
    assert.equal(review.action(row.ticket,v.revision,false),false);
    review.poll([row]);await review.idle();assert.equal(turns,1);
    assert.equal(review.view().message.includes('10.4'),variant==='SL 10.4',variant);
    assert.ok(calls.every(x=>['mt5_get_market_context','mt5_get_open_positions','mt5_get_market_snapshot'].includes(x)));
    now+=31000;assert.ok(!review.view().message.includes('10.4'));
    review.poll([{...row,volume:0.02}]);assert.equal(review.view().selected,false);
    review.poll([{...row,magic:26051}]);assert.equal(review.view(),null);
    review.poll([row,row]);assert.equal(review.view(),null);
  }
});

test('Multiple manual positions show individual and combined risk, never a false zero or auto-adoption',async()=>{
  for (const known of [true,false]) {
    const d=dashboard();const positions=[5,1].map((risk,i)=>({ticket:71+i,magic:0,symbol:'XAUUSDc',volume:0.01,
      risk_known:known,risk_to_stop_account_currency:known?risk:null}));
    await d.send({liveSession:'mock',mt5Ok:true,markets:[],signals:[],positions,capital:{riskPct:known?6:null},
      paused:false,tradingEnabled:true,autoTrade:false,autoPositionManagement:false,emergencyStop:false});
    const rows=d.el('manual-advice').children;
    assert.match(rows[0].textContent,known?/6\.00%.*Vượt ngưỡng/:/Chưa xác minh/);
    assert.match(rows[1].textContent,known?/5\.00%.*Vượt ngưỡng/:/Chưa xác minh/);
    assert.match(rows[2].textContent,known?/1\.00%/:/Chưa xác minh/);
    assert.ok(rows.every(x=>!x.onclick));assert.deepEqual(d.posts,[]);
  }
});

test('Manual controls warn above 1% and only submit advice selection',async()=>{
  const d=dashboard();await d.send({liveSession:'mock',mt5Ok:true,markets:[],signals:[],positions:[{ticket:71,magic:0,symbol:'XAUUSDc'}],
    manualAdvice:{ticket:71,revision:3,selected:false},capital:{riskPct:5.33},paused:false,tradingEnabled:true,
    autoTrade:false,autoPositionManagement:false,emergencyStop:false});
  const [info,button]=d.el('manual-advice').children;
  assert.match(info.textContent,/5.33%.*Vượt ngưỡng 1%/);await button.onclick();
  assert.deepEqual(d.posts,[['/api/manual-advice',{ticket:71,revision:3,on:true}]]);
});

for (const variant of ['TP 12','HALF','CLOSE','SL 9.5','SL 10.1','SL 8','veto','off','revoked','manual','uncertain','no-target SL','no-target TP']) {
  const noTarget=variant.startsWith('no-target');
  test(`PM offline ${variant}`,async t=>{
    const dir=mkdtempSync(join(tmpdir(),'desk-mgmt-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const symbol='BTCUSDc', lock=join(dir,'lock');
    const controller=new AutoTradingController(join(dir,'auto.json'));
    const journal=positionJournal(join(dir,'plan.json'));
    const row={ticket:777,identifier:450,symbol,magic:variant==='manual'?0:26051,direction:'BUY',open_price:9,
      volume:0.2,current_price:10,stop_loss:9.1,take_profit:noTarget?null:11};
    const requests=[];
    const send=livePort(lock,()=>{},(_cmd,args)=>{
      const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      let order;
      child.stdin.on('data',data=>{
        if(!order){ order=JSON.parse(String(data));child.stdout.write('READY\n');return; }
        assert.equal(String(data),`COMMIT ${order.cycle}\n`);
        assert.equal(existsSync(lock),true);
        if (args.at(-1)==='--live-plan') child.stdout.end('FILLED {"deal":333,"price":9,"ticket":777,"identifier":450}\n');
        else { assert.equal(args.at(-1),'--live-manage'); requests.push(order);child.stdout.end(variant==='uncertain'?'UNCERTAIN\n':'MANAGED 777\n'); }
      });
      return child;
    },journal);
    await send({symbol,side:'buy',entry_price:9,volume:0.2,stop_loss:8,take_profit:row.take_profit,cycle:'fake'},()=>true,{targets:noTarget?[]:[11],trigger:{kind:'IMMEDIATE'}});
    assert.equal(journal.read().tp,row.take_profit);
    journal.confirm({...journal.read(),action:'SL',level:9.1},null);
    const mt5={async callTool(name){
      if(name==='mt5_get_open_positions')return {account_currency:'VNC',count:1,positions:[row]};
      if(name==='mt5_get_market_context')return contextFixture(symbol);
      if(name==='mt5_get_market_snapshot')return snapshotFixture(symbol);
      throw new Error('unexpected tool');
    }};
    let calls=0;
    const client={model:'offline',async *stream({system}){
      calls++;
      const id=/MARKER: ([a-f0-9-]+) HOLD/.exec(system)?.[1];
      const role=/Marker: (PLAN|APPROVE|DECISION)\./.exec(system)?.[1];
      const choice=noTarget ? (variant==='no-target SL'?'SL 9.5':'TP 12') :
        variant==='veto' && role==='APPROVE'?'HOLD':/^[A-Z]/.test(variant)?variant:'CLOSE';
      if(variant==='revoked' && role==='DECISION')controller.setAutoPositionManagement(false);
      yield {type:'text',text:role?`${role}: ${id} ${choice}`:'Synthetic analyst report'};
      yield {type:'finish',reason:'stop',usage:{inputTokens:1,outputTokens:1}};
    }};
    const pm=management({mt5,controller,journal,send,log:()=>{},blocked:()=>false,onUncertain:()=>{},
      analyze:deskAnalyzer(client,[symbol]),budget:{check:()=>({allowed:true}),record(){}}});
    if(variant!=='off')controller.setAutoPositionManagement(true);
    pm.poll([row]);await pm.idle();
    assert.equal(calls,['off','manual'].includes(variant)?0:9,pm.status());
    const allowed=['TP 12','HALF','CLOSE','SL 9.5','uncertain','no-target SL'].includes(variant);
    if(noTarget) assert.equal(journal.read().tp,null);
    if(variant==='no-target SL') assert.equal(journal.read().sl,9.5);
    assert.equal(requests.length,Number(allowed),pm.status());
    assert.equal(controller.canAutoEntry(),false);
    assert.equal(controller.snapshot().emergencyStop,variant==='uncertain');
    assert.equal(existsSync(lock),variant==='uncertain');
    if(variant==='HALF')assert.equal(journal.read().volume,0.1);
    if(variant==='TP 12')assert.equal(journal.read().tp,12);
    if(variant==='CLOSE')assert.equal(journal.read(),null);
  });
}
