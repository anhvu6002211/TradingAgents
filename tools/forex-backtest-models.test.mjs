import test from 'node:test';
import assert from 'node:assert/strict';
import {compareModels} from './forex-backtest-models.mjs';

const id = n => `c1d14209-572d-45a2-a6cf-${String(n).padStart(12,'0')}`;
const label = (n,model='fixture/a')=>({symbol:'SIM',cycle_id:id(n),model});
const row = (n,r,at='2026-01-05T00:00:00Z')=>({symbol:'SIM',cycle_id:id(n),at,resolvedAt:at,r,
  classification:r===null?'unknown':r>0?'win':'loss'});

test('only match exact identifiers and compare complete unique shared opportunities',()=>{
  const rows=[row(1,2),row(2,-1),row(3,1,'2026-01-06T00:00:00Z'),row(4,null),row(5,3)];
  const labels=[{...label(1),inputTokens:100,outputTokens:20,elapsedMs:0},label(2,'fixture/b'),
    label(3),label(4,'fixture/b'),{...label(5),symbol:'ALT'}];
  const a=compareModels(structuredClone(rows),labels);
  assert.equal(a.unlabeled,1); assert.equal(a.unmatchedLabels,1);
  assert.equal(a.common,0); assert.equal(a.models[1].unknown,1);
  assert.deepEqual(a.models[0].elapsedMs,{count:1,mean:0});
  assert.deepEqual(a.models[0].inputTokens,{count:1,mean:100});
  assert.deepEqual(a.models[1].inputTokens,{count:0,mean:null});
  assert.equal(a.models[0].meanR,1.5);
  const b=compareModels(rows.slice(0,3),labels.slice(0,3).reverse());
  assert.equal(b.common,1);
  assert.deepEqual(b.models.map(m=>m.commonMeanR),[2,-1]);
  assert.equal(rows[1].model,'fixture/b');
  assert.equal(compareModels([row(1,1),row(2,null)],labels.slice(0,2)).common,0);
  assert.equal(compareModels([row(1,1)],[label(1)]).common,0);
});
test('reject duplicate attribution, bad counters and arbitrary metadata',()=>{
  for(const extra of [{extra:'private'},{inputTokens:1},{elapsedMs:-1},{elapsedMs:1.2},{model:'bad id'},{cycle_id:'bad'}]) {
    assert.throws(()=>compareModels([],[{...label(1),...extra}]),/^Error: INVALID_MODEL_LABEL$/);
  }
  assert.throws(()=>compareModels([],[label(1),label(1,'fixture/b')]),/DUPLICATE_MODEL_LABEL/);
});
test('match UUIDs case-insensitively, reject case-only duplicates, and clear stale labels',()=>{
  const upper=id(1).toUpperCase();
  const a=compareModels([row(1,2)], [{...label(1),cycle_id:upper}]);
  assert.equal(a.common,0); assert.equal(a.models[0].signals,1);
  const b=compareModels([{...row(2,2),cycle_id:id(2).toUpperCase()}],[label(2)]);
  assert.equal(b.unlabeled,0); assert.equal(b.models[0].signals,1);
  assert.throws(()=>compareModels([],[label(1),{...label(1),cycle_id:upper}]),/^Error: DUPLICATE_MODEL_LABEL$/);
  const rows=[row(1,2)];
  compareModels(rows,[label(1)]);
  assert.equal(rows[0].model,'fixture/a');
  const cleared=compareModels(rows,[]);
  assert.equal(cleared.unlabeled,1); assert.equal(cleared.models.length,0);
  assert.equal(rows[0].model,undefined);
});
test('accept discovery and nested model IDs up to 200 characters',()=>{
  const a=compareModels([row(1,2),row(2,-1)],[label(1,'model:free'),label(2,'provider/team/sub')]);
  assert.deepEqual(a.models.map(m=>m.model),['model:free','provider/team/sub']);
  const long=n=>'p/'+'a'.repeat(n-2);
  assert.equal(compareModels([row(1,2)],[label(1,long(200))]).models[0].model,long(200));
  assert.throws(()=>compareModels([],[label(1,long(201))]),/^Error: INVALID_MODEL_LABEL$/);
});
