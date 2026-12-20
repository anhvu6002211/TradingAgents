// Offline: scripted client and fake stdin/stdout only. Never import the launcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {positionJournal,management} from './deepseek-management.mjs';
import {deskAnalyzer,livePort} from './deepseek-live.mjs';
import {contextFixture,snapshotFixture} from './forex-context-fixture.mjs';
import {AutoTradingController} from '../.forex-desk/deepseek-live-build/forex/auto-controller.js';

for (const variant of ['TP 12','HALF','CLOSE','SL 9.5','SL 10.1','SL 8','veto','off','revoked','manual','uncertain']) {
  test(`PM offline ${variant}`,async t=>{
    const dir=mkdtempSync(join(tmpdir(),'desk-mgmt-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const symbol='BTCUSDc', lock=join(dir,'lock');
    const controller=new AutoTradingController(join(dir,'auto.json'));
    const journal=positionJournal(join(dir,'plan.json'));
    const row={ticket:777,identifier:450,symbol,magic:variant==='manual'?0:26051,direction:'BUY',open_price:9,
      volume:0.2,current_price:10,stop_loss:9.1,take_profit:11};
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
    await send({symbol,side:'buy',entry_price:9,volume:0.2,stop_loss:8,take_profit:11,cycle:'fake'},()=>true,{targets:[11],trigger:{kind:'IMMEDIATE'}});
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
      const choice=variant==='veto' && role==='APPROVE'?'HOLD':/^[A-Z]/.test(variant)?variant:'CLOSE';
      if(variant==='revoked' && role==='DECISION')controller.setAutoPositionManagement(false);
      yield {type:'text',text:role?`${role}: ${id} ${choice}`:'Synthetic analyst report'};
      yield {type:'finish',reason:'stop',usage:{inputTokens:1,outputTokens:1}};
    }};
    const pm=management({mt5,controller,journal,send,log:()=>{},blocked:()=>false,onUncertain:()=>{},
      analyze:deskAnalyzer(client,[symbol]),budget:{check:()=>({allowed:true}),record(){}}});
    if(variant!=='off')controller.setAutoPositionManagement(true);
    pm.poll([row]);await pm.idle();
    assert.equal(calls,['off','manual'].includes(variant)?0:9,pm.status());
    const allowed=['TP 12','HALF','CLOSE','SL 9.5','uncertain'].includes(variant);
    assert.equal(requests.length,Number(allowed),pm.status());
    assert.equal(controller.canAutoEntry(),false);
    assert.equal(controller.snapshot().emergencyStop,variant==='uncertain');
    assert.equal(existsSync(lock),variant==='uncertain');
    if(variant==='HALF')assert.equal(journal.read().volume,0.1);
    if(variant==='TP 12')assert.equal(journal.read().tp,12);
    if(variant==='CLOSE')assert.equal(journal.read(),null);
  });
}
