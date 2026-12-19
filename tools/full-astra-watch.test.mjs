import assert from 'node:assert/strict';
import {test} from 'node:test';
import {watchDesk} from './full-astra-watch.mjs';

// A virtual clock drives the real foreground loop. No bridge or HTTP transport.
for (const mode of ['unfunded','ok','timeout','risk error']) {
  test(`watch: ${mode}, outage, pause, recovery and stop`,async()=>{
    const controller = new AbortController();
    const events = [];
    let pass = 0, calls = 0, reads = 0;
    await watchDesk({
      signal:controller.signal,
      paused:()=>pass === 1,
      notify:(stage,status,_,extra)=>events.push({stage,status,extra}),
      observe:async()=>{
        reads++;
        if (pass === 0 || pass === 3) throw Error('QUOTE');
        return {bid:10,ask:11};
      },
      analyze:mode === 'unfunded' ? undefined : async()=>{
        calls++;
        assert.equal(pass,2);
        if (mode !== 'ok') throw Error(mode);
      },
      wait:async(ms,_,{signal})=>{
        assert.equal(ms,30000);
        assert.equal(signal,controller.signal);
        if (++pass === 6) controller.abort();
      },
    });
    assert.equal(reads,5);
    assert.equal(calls,mode === 'unfunded' ? 0 : 1);
    assert.equal(events.filter(e=>e.stage==='API' && e.status==='OFF').length,calls);
    assert.equal(events.filter(e=>e.stage==='MT5' && e.extra.decision==='HOLD').length,2);
    assert.equal(events.filter(e=>e.stage==='desk' && e.extra.decision==='HOLD').length,['timeout','risk error'].includes(mode)?1:0);
  });
}

test('stop during a pending read cannot dispatch analysis',async()=>{
  const controller = new AbortController();
  let calls = 0;
  await watchDesk({signal:controller.signal,paused:()=>false,notify:()=>{},
    observe:async()=>{controller.abort(); return {bid:1};},
    analyze:async()=>{ calls++; },wait:async()=>assert.fail('unexpected sleep')});
  assert.equal(calls,0);
});
