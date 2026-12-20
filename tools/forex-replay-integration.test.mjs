import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readDecision } from '../dist/forex/entry-contract.js';
import { estimatedNetR } from '../dist/forex/signal-quality.js';
import { replaySignal } from './forex-context-fixture.mjs';
import { convertExports } from './forex-mt5-export.mjs';
import { signalJournal } from './forex-signal-journal.mjs';
import { dashboard } from './forex-web-fixture.mjs';

const history = fileURLToPath(new URL('./forex-history.mjs', import.meta.url));
const symbol = 'EURUSDc';
const header = '<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>';
const other = 'GBPUSDc';
// TSV times are UTC+2; signals use UTC. Simultaneous symbols share a cycle.
const candle = (time, prices = [10,12,10,11], day = 5) =>
  [`2026.01.0${day}`, time+':00', ...prices, 8, 0, 5].join('\t');
function signal(market, hour = 12, minute = 0, day = 5) {
  const at = Date.UTC(2026,0,day,hour,minute);
  const id = `c1d14209-572d-45a2-a6cf-${String(at / 1000).padStart(12,'0')}`;
  const row = replaySignal(market, at, id);
  for (const [frame,minutes] of [['M15',15],['H1',60],['H4',240]]) {
    const period = minutes * 60000;
    row.quality.asOf[frame] = new Date(at - at % period).toISOString();
  }
  return row;
}

async function setupReplay(ctx, signals) {
  const dir = await mkdtemp(join(tmpdir(), 'desk-replay-'));
  ctx.after(() => rm(dir, {recursive:true, force:true}));
  const warnings = [];
  const journal = signalJournal({dir, validators:{readDecision,estimatedNetR}, warn:w => warnings.push(w)});
  for (const signal of signals) journal.record({type:'signal', signal});
  await journal.drain();
  assert.deepEqual(warnings, []);
  const d = dashboard();
  const initialCalls = [...d.calls];
  const input = d.el('report-file');
  const view = d.el('report-view');

  async function replay(series, expectedExit = 0, frame = 'M15', labels) {
    const bars = join(dir, frame+'.jsonl'), out = join(dir, frame);
    const args = [];
    for (const [market, rows] of Object.entries(series)) {
      const tsv = join(dir, `${market}-${frame}.tsv`);
      await writeFile(tsv, [header,...rows].join('\r\n'));
      args.push(market,frame,'+02:00',tsv);
    }
    await convertExports(bars, args);
    const models = join(dir,'models.jsonl');
    if (labels) await writeFile(models,labels.map(x=>JSON.stringify(x)).join('\n'));
    const run = spawnSync(process.execPath, [history,bars,join(dir,'learning-signals.jsonl'),out,...(labels?[models]:[])],
      {cwd:dir, encoding:'utf8', timeout:15000});
    assert.ifError(run.error);
    assert.equal(run.status, expectedExit, run.stderr);
    const manifest = JSON.parse(await readFile(join(out,'manifest.json'),'utf8'));
    assert.equal(manifest.signals, signals.length);
    for (const [market, rows] of Object.entries(series)) {
      assert.equal(manifest.coverage[market][frame].count, rows.length);
    }
    const data = await readFile(join(out,'report.json'));
    const report = JSON.parse(data.toString());
    assert.equal(manifest.scored, report.baseline.count);
    input.files = [new Blob([data])];
    await input.onchange();
    assert.deepEqual(d.calls, initialCalls);
    assert.deepEqual(d.posts, []);
    assert.match(d.el('report-note').textContent, /Mô phỏng từ tệp cục bộ/);
    return {report, manifest};
  }
  return {replay, view, d};
}

test('labels from the optional file reach the dashboard without affecting the replay', async ctx => {
  const a=signal(symbol), b=signal(symbol), c=signal(symbol,12,0,6);
  b.cycle_id='c1d14209-572d-45a2-a6cf-000000000001';
  const {replay,view,d}=await setupReplay(ctx,[a,b,c]);
  const labels=[a,b].map((s,i)=>({symbol,cycle_id:s.cycle_id,model:'fixture/m'+i,elapsedMs:100+i,inputTokens:30,outputTokens:20}));
  const {report}=await replay({[symbol]:[candle('14:00'),candle('14:00',undefined,6)]},0,'M15',labels);
  assert.equal(report.baseline.count,2);
  assert.equal(report.learning.comparison.common,1);
  assert.equal(report.learning.comparison.unlabeled,1);
  assert.equal(report.strategy.excludedTies,2);
  assert.equal(report.strategy.status,'INSUFFICIENT_DAYS');
  assert.match(view.textContent,/Loại 2 tín hiệu.*So sánh model.*fixture\/m0.*100\.00 \(1\).*fixture\/m1/);
  const filter=d.el('report-model');
  filter.value='fixture/m1'; filter.onchange();
  assert.match(d.el('report-rows').textContent,/fixture\/m1/);
  assert.doesNotMatch(d.el('report-rows').textContent,/fixture\/m0/);
  filter.value=':unlabeled'; filter.onchange();
  assert.match(d.el('report-rows').textContent,/Không rõ/);
  const file=d.el('report-file');
  for (const patch of [{model:'<invalid>'},{meanR:-10},{commonMeanR:0},{winRate:0},{missed:1,count:0}]) {
    const bad=structuredClone(report);
    Object.assign(bad.learning.comparison.models[0],patch);
    file.files=[new Blob([JSON.stringify(bad)])]; await file.onchange();
    assert.match(d.el('report-note').textContent,/không hợp lệ/);
    assert.equal(view.textContent,'');
  }
  assert.deepEqual(d.posts,[]);
});

test('offline journal and TSV → replay CLI → local report, then missing M15 in the same view', async ctx => {
  const {replay,view,d} = await setupReplay(ctx, [signal(symbol),signal(symbol,12,0,6)]);
  const series = {[symbol]:[candle('14:00'),candle('14:00',undefined,6)]};
  const {report:full} = await replay(series);
  assert.equal(full.baseline.count, 2);
  assert.equal(full.baseline.wins, 2);
  assert.equal(full.strategy.splitUtc, '2026-01-06T00:00:00.000Z');
  assert.equal(full.strategy.bySymbol[symbol].test.baseline.wins, 1);
  assert.match(view.textContent, /Gốc<\/th><td>2<\/td><td>100\.0%.*Ngoài mẫu.*EURUSDc.*Thiếu mẫu lựa chọn/);

  assert.match(view.textContent,/Học từ lịch sử/);
  const bad=structuredClone(full);
  bad.strategy.bySymbol[symbol].scoreStudy.status='REVIEW_ONLY';
  const file=d.el('report-file');
  file.files=[new Blob([JSON.stringify(bad)])]; await file.onchange();
  assert.match(d.el('report-note').textContent,/không hợp lệ/);
  assert.equal(view.textContent,'');
  // Higher-timeframe candles with identical prices must not substitute for M15.
  const {report:missing} = await replay(series, 2, 'H1');
  assert.equal(missing.baseline.count, 0);
  assert.match(view.textContent,/Điểm tín hiệu v1/);
  assert.deepEqual(missing.learning.observations.map(r=>r.score),full.learning.observations.map(r=>r.score));
  assert.equal(missing.baseline.reasons.missingBars, 2);
  assert.equal(missing.learning.bySymbol[symbol].unknown, 2);
  assert.equal(missing.learning.bySymbol[symbol].wins, 0);
  assert.match(view.textContent, /Gốc<\/th><td>0<\/td><td>—.*EURUSDc<\/th><td>0<\/td>.*<td>2<\/td><td>0<\/td>/);
  assert.doesNotMatch(view.textContent, /100\.0%/);
});

// Read one row only: a percentage in another table must not satisfy the check.
function cells(view, label) {
  const row = view.textContent.split('</tr>').find(r => r.includes(`scope="row">${label}</th>`));
  assert.ok(row, `Missing report row: ${label}`);
  return Array.from(row.matchAll(/<td>([^<]*)<\/td>/g), m => m[1]);
}

const stop = [10,11,9,10];
test('a mid-trade gap keeps the portfolio occupied until exactly the 16th M15 close', async ctx => {
  const {replay,view} = await setupReplay(ctx, [signal(symbol),signal(other,15,45),signal(other,16)]);
  const {report,manifest} = await replay({
    // No 14:15 bar: the apparent target at 14:30 cannot decide the outcome.
    [symbol]:[candle('14:00',[10,11,10,11]),candle('14:30')],
    [other]:[candle('17:45'),candle('18:00',stop)],
  });
  assert.equal(manifest.coverage[symbol].M15.gaps, 1);
  assert.equal(manifest.coverage[other].M15.gaps, 0);
  assert.equal(manifest.scored, 1);
  assert.deepEqual(report.baseline.reasons, {missingBars:1,stop:1});
  assert.equal(report.baseline.overlap, 1);
  const rows = report.learning.observations;
  assert.deepEqual(rows.map(r => [r.symbol,r.selection,r.classification]), [
    [symbol,'selected','unknown'],[other,'overlap','win'],[other,'selected','loss'],
  ]);
  assert.equal(rows[0].r, null);
  assert.equal(rows[0].resolvedAt, null);
  assert.deepEqual(cells(view,'Gốc').slice(0,2), ['1','0.0%']);
  assert.deepEqual(cells(view,symbol).slice(-3), ['0','1','0']); // missed, unknown, overlap
  assert.deepEqual(cells(view,other).slice(-3), ['0','0','1']);
});

for (const first of [symbol,other]) {
  test(`simultaneous signals: journal order selects ${first}, both markets learn independently`, async ctx => {
    const second = first === symbol ? other : symbol;
    const {replay,view} = await setupReplay(ctx, [signal(first),signal(second)]);
    // Keep TSV order fixed while reversing only the journal order.
    const {report,manifest} = await replay({[symbol]:[candle('14:00',stop)], [other]:[candle('14:00')]});
    assert.equal(manifest.scored, 1);
    assert.equal(report.baseline.overlap, 1);
    assert.deepEqual(report.baseline.reasons, first === symbol ? {stop:1} : {target:1});
    const {observations,bySymbol} = report.learning;
    assert.deepEqual(observations.map(r => [r.symbol,r.selection]), [[first,'selected'],[second,'overlap']]);
    assert.equal(bySymbol[symbol].losses, 1);
    assert.equal(bySymbol[other].wins, 1);
    assert.equal(report.baseline.netR, bySymbol[first].netR);
    assert.deepEqual(cells(view,'Gốc').slice(0,2), ['1',first === symbol ? '0.0%' : '100.0%']);
    assert.deepEqual(cells(view,symbol).slice(0,2), ['1','0.0%']);
    assert.deepEqual(cells(view,other).slice(0,2), ['1','100.0%']);
    assert.equal(cells(view,first).at(-1), '0');
    assert.equal(cells(view,second).at(-1), '1');
  });
}

// BUY LIMIT at 10, TP 12, SL 9. The high alone says nothing about a fill.
function limitSignal(minute = 0) {
  const row = signal(symbol,12,minute);
  row.ai.order_type = 'LIMIT';
  return row;
}
const waiting = time => candle(time,[11,12,10.5,11]);

test('LIMIT filled on the last eligible M15 can still take profit after expiry', async ctx => {
  const {replay,view} = await setupReplay(ctx,[limitSignal()]);
  const {report} = await replay({[symbol]:[
    waiting('14:00'),waiting('14:15'),waiting('14:30'),
    candle('14:45',[11,11,10,10.5]),candle('15:00',[11,12,11,12]),
  ]});
  const [row] = report.learning.observations;
  assert.equal(row.order_type,'LIMIT');
  assert.equal(row.resolvedAt,'2026-01-05T13:15:00.000Z');
  assert.deepEqual(report.baseline.reasons,{target:1});
  assert.equal(row.classification,'win');
  assert.deepEqual(cells(view,symbol).slice(0,2),['1','100.0%']);
});

for (const minute of [0,1]) {
  test(`LIMIT at 12:0${minute} UTC cannot fill on a bar starting at or straddling expiry`, async ctx => {
    const {replay,view} = await setupReplay(ctx,[limitSignal(minute)]);
    // At 12:01 the first bar is already open and the 13:00 bar ends after expiry.
    const {report} = await replay({[symbol]:[
      minute ? candle('14:00') : waiting('14:00'),waiting('14:15'),waiting('14:30'),waiting('14:45'),
      candle('15:00'),candle('15:15'),
    ]},2);
    const [row] = report.learning.observations;
    assert.deepEqual(report.baseline.reasons,{unfilled:1});
    assert.equal(row.resolvedAt,`2026-01-05T13:0${minute}:00.000Z`);
    assert.equal(row.classification,'missed');
    assert.equal(row.r,null);
    assert.deepEqual(cells(view,symbol).slice(-3),['1','0','0']);
    assert.deepEqual(cells(view,'Gốc').slice(0,3),['0','—','—']);
  });
}

test('missing bar before LIMIT fill reserves the last possible holding window', async ctx => {
  const {replay,view} = await setupReplay(ctx,[limitSignal(),signal(other,16,30),signal(other,16,45)]);
  const {report,manifest} = await replay({
    [symbol]:[waiting('14:00'),candle('14:30'),candle('14:45')],
    [other]:[candle('18:30'),candle('18:45',stop)],
  });
  assert.equal(manifest.coverage[symbol].M15.gaps,1);
  assert.deepEqual(report.baseline.reasons,{missingBars:1,stop:1});
  assert.equal(report.baseline.overlap,1);
  const [pending,early,boundary] = report.learning.observations;
  assert.equal(pending.classification,'unknown');
  assert.equal(pending.r,null);
  assert.equal(pending.resolvedAt,null);
  assert.deepEqual([early.selection,boundary.selection],['overlap','selected']);
  assert.deepEqual(cells(view,symbol).slice(-3),['0','1','0']);
  assert.deepEqual(cells(view,'Gốc').slice(0,2),['1','0.0%']);
});

test('LIMIT does not book an unproven intrabar target before a subsequent stop', async ctx => {
  const {replay,view} = await setupReplay(ctx,[limitSignal()]);
  const {report} = await replay({[symbol]:[
    waiting('14:00'),candle('14:15',[11,12,10,10.5]),candle('14:30',stop),
  ]});
  const [row] = report.learning.observations;
  assert.deepEqual(report.baseline.reasons,{stop:1});
  assert.equal(row.resolvedAt,'2026-01-05T12:45:00.000Z');
  assert.equal(row.classification,'loss');
  assert.equal(row.r,-1);
  assert.deepEqual(cells(view,symbol).slice(0,3),['1','0.0%','-1.00']);
});
