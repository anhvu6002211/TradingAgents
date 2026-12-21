import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboard } from './forex-web-fixture.mjs';

test('LIMIT and WAIT explain separately, escape AI conditions and refresh same-cycle receipts',async()=>{
  const d=dashboard(), s={cycle_id:'c1',symbol:'ETHUSDc',final:'HOLD',displayStatus:'BLOCKED',at:new Date().toISOString(),
    ai:{decision:'BUY',order_type:'LIMIT',status:'CONDITIONAL',conditions:['<img>']},execution:'NOT_READY',
    finalCheck:{status:'NOT_CHECKED'},prechecks:[{status:'REJECTED',reasons:['Spread cao'],proposal:'other',side:'buy',entry:9,stop:8},
      {status:'UNVERIFIED',reasons:['Thiếu dữ liệu'],proposal:'other2',side:'buy',entry:9,stop:8}]};
  const send=()=>d.send({liveSession:'fixture',markets:[],positions:[],signals:[s],paused:false,tradingEnabled:true,
    autoTrade:false,autoPositionManagement:false,emergencyStop:false,shadow:{status:'WAIT',waiting:['EURUSDc: thiếu dữ liệu'],
      attemptCount:3,lastAttempt:{at:Date.UTC(2026,11,20,10,0,0),status:'WATCH'}}});
  await send(); const view=d.el('signals');
  assert.match(d.el('shadow-status').textContent,/EURUSDc: thiếu dữ liệu/);
  assert.match(d.el('shadow-status').textContent,/Số lượt quét đã lưu: 3/);
  assert.match(d.el('shadow-status').textContent,/Lần gần nhất: .* · Đã ghi nhận ứng viên/);
  assert.match(view.textContent,/Chờ điều kiện.*&lt;img&gt;.*1 bị từ chối · 1 chưa xác minh.*Spread cao.*Chưa chạy.*chưa gửi/);
  assert.doesNotMatch(view.textContent,/<img>/);
  Object.assign(s,{cycle_id:'c2',final:'BUY',displayStatus:'BUY',execution:'LIVE_CONFIRMED',ai:{decision:'BUY',order_type:'LIMIT',status:'READY_TO_EXECUTE'},finalCheck:{status:'APPROVED'}});
  for(const receipt of ['PENDING','FILLED']) {s.receipt=receipt;d.tick();await send();assert.match(view.textContent,new RegExp(receipt));}
  assert.doesNotMatch(view.textContent,/PENDING/);assert.deepEqual(d.posts,[]);
});

function open(d, data, name='report.json') {
  const file=d.el('scanner-file');
  file.files=[{name,size:100,text:async()=>JSON.stringify(data)}];
  return file.onchange();
}
function holdout(){
  const s={selected:1,scored:1,unknown:0,overlap:0,purged:0,net_positive:0,mean_net_bp:-2,status:'INSUFFICIENT'};
  const groups={extra_when_five_hold:s,five:{...s,mean_net_bp:-6},wide:{...s,mean_net_bp:-7}};
  const m={horizons:{'1h':groups,'4h':groups,'8h':groups}};
  const scenario={models:{V1:m,V3:m}};
  return {status:'REPLAYED_NOT_PNL',protocol:{scope:'OFFLINE_HISTORICAL_HOLDOUT_NOT_PNL',
    score_start_utc:'2026-05-01T00:00:00Z',end_exclusive_utc:'2026-11-01T00:00:00Z',
    lock_sha256:'298411b4e21f8b00eda2769d4f849f5f8118cf734075447d1492f448e28b98b8',
    symbols:Array.from({length:29},(_,i)=>'TEST'+i)},calibration:{ETHUSDc:{max_spread:0}},
    scenarios:{primary_25:scenario,spread_only:scenario,stress_100:scenario}};
}
test('holdout is local and read-only; switch groups and discard stale tables', async()=>{
  const d=dashboard(), calls=d.calls.slice(), view=d.el('scanner-view');
  await open(d,holdout());
  assert.match(view.textContent,/V1 · 1h.*-2.00.*V3 · 8h.*Thiếu mẫu/);
  assert.match(d.el('scanner-note').textContent,/ETHUSDc/);
  const group=d.el('scanner-group');group.value='wide';group.onchange();
  assert.match(view.textContent,/-7.00/);
  const wrong=holdout();wrong.protocol.lock_sha256='wrong';
  for(const [doc,name] of [[wrong,'report.json'],[holdout(),'report.json.part'],[{},'check.json']]){
    await open(d,doc,name);assert.equal(view.textContent,'');assert.equal(d.el('scanner-options').hidden,true);
  }
  assert.deepEqual(d.calls,calls);assert.deepEqual(d.posts,[]);
});
test('watchlist escapes file content and respects close during read',async()=>{
  const d=dashboard(), view=d.el('scanner-view');
  const data={scope:'OFFLINE_WATCHLIST_ONLY',source:'SIMULATED',status:'WATCHLIST',cutoff_utc:'2026-05-01T12:00:00Z',shortlist:['EURJPYc'],
    rows:[{symbol:'EURJPYc',reason:'WATCHLIST',score:85,net_rr:1.75,setup:'<img onerror=alert(1)>'}]};
  await open(d,data);assert.match(view.textContent,/EURJPYc.*&lt;img/);assert.doesNotMatch(view.textContent,/<img/);
  const read=open(d,data);d.el('scanner-reset').onclick();await read;
  assert.equal(view.textContent,'');assert.deepEqual(d.posts,[]);
});
test('market row shows queued then running recovery without posting',async()=>{
  const d=dashboard(), m={symbol:'BTCUSDc',running:false,recovery:'queued'};
  const send=()=>d.send({liveSession:'fixture',markets:[m],positions:[],signals:[],paused:false,tradingEnabled:true,
    autoTrade:false,autoPositionManagement:false,emergencyStop:false,running:m.running,recovery:m.recovery});
  const status=()=>{
    const row=d.el('market-list').children[0];
    return row.children[1].children.map(e=>e.textContent).join(' ');
  };
  await send();
  assert.match(status(),/Chờ phục hồi/);assert.match(status(),/0\/1/);
  d.tick();Object.assign(m,{running:true,recovery:'running'});await send();
  assert.match(status(),/Đang phục hồi/);assert.match(status(),/1\/1/);
  assert.deepEqual(d.posts,[]);
});
