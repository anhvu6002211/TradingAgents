import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fingerprint, simulateBudget } from './astra-phase2-budget.mjs';

// Synthetic bounds only; they say nothing about the live provider's billing contract.
const roles = ['main','fx-trend-analyst','fx-technical-analyst','fx-macro-analyst',
  'fx-sentiment-analyst','fx-bull-researcher','fx-bear-researcher','fx-trader-agent','fx-risk-challenger'];
const body = {model:'jpt/gpt-6.3-astra',messages:[{role:'user',content:'SIM'}],max_tokens:256};
const meta = {digest:fingerprint('metadata'),tariffCeilingsVerified:true,extraMicroVnd:1};
function quote(role = 'main', request = body) {
  return {digest:fingerprint(role,request),tariffCeilingsVerified:true,extraMicroVnd:1,
    maxInput:100,maxOutputIncludingReasoning:request.max_tokens,maxCacheRead:10,maxCacheWrite:50};
}
function start(cap = 100_000_000) {
  const run = simulateBudget(cap);
  const first = run.reserve('metadata',undefined,meta);
  assert.equal(first.hold,2n);
  first.settle(1);
  return run;
}

test('no implicit budget or free metadata; cannot skip or repeat GET',()=>{
  for (const n of [undefined,0,-1,NaN,Infinity,1.3,Number.MAX_SAFE_INTEGER+1]) assert.throws(()=>simulateBudget(n),/BLOCKED/);
  assert.throws(()=>simulateBudget(10).reserve('metadata'),/BLOCKED/);
  assert.throws(()=>simulateBudget(10).reserve('main',body,quote()),/BLOCKED/);
  assert.throws(()=>start().reserve('metadata',undefined,meta),/BLOCKED/);
});

test('missing or invalid ceilings and altered payloads fail closed',()=>{
  for (const field of Object.keys(quote())) {
    assert.throws(()=>start().reserve('main',body,{...quote(),[field]:undefined}),/BLOCKED/);
  }
  for (const patch of [{maxInput:0},{maxInput:NaN},{maxCacheRead:-1},{maxCacheWrite:0.1},
    {maxOutputIncludingReasoning:255},{tariffCeilingsVerified:false}]) {
    assert.throws(()=>start().reserve('main',body,{...quote(),...patch}),/BLOCKED/);
  }
  assert.throws(()=>start().reserve('main',{...body,messages:[]},quote()),/BLOCKED/);
  for (const request of [{...body,model:'other'},{...body,max_tokens:768}]) {
    assert.throws(()=>start().reserve('main',request,quote('main',request)),/BLOCKED/);
  }
});

test('input, output, both cache fees, extras and contingency, ceiling to one micro-VND',()=>{
  // (120000 + 1152000 + 3000 + 60000 + 1) * 1.10 = 1468501.1
  const total = 1_468_502 + 2;
  assert.throws(()=>start(total-1).reserve('main',body,quote()),/exceed budget/);
  const run = start(total);
  const held = run.reserve('main',body,quote());
  assert.equal(held.reserved,BigInt(total));
  held.settle(0);
  const next = {...body,max_tokens:768};
  assert.throws(()=>run.reserve('main',next,quote('main',next)),/exceed budget/);
});

test('timeout or ambiguous charge never frees the reservation or allows retry',()=>{
  for (const cost of [undefined,-1,NaN,1_468_503]) {
    const run = start();
    const held = run.reserve('main',body,quote());
    assert.throws(()=>run.reserve('main',body,quote()),/pending/);
    assert.throws(()=>held.settle(cost),/BLOCKED/);
    assert.throws(()=>held.settle(0),/already settled/);
    const next = {...body,max_tokens:768};
    assert.throws(()=>run.reserve('main',next,quote('main',next)),/stopped/);
  }
});

test('one metadata slot then exactly two ordered slots per role; no twentieth call',()=>{
  const run = start();
  let count = 1;
  for (const role of roles) for (const max_tokens of [256,768]) {
    const request = {...body,max_tokens};
    const held = run.reserve(role,request,quote(role,request));
    assert.equal(held.number,++count);
    held.settle(500);
  }
  assert.equal(count,19);
  assert.throws(()=>run.reserve('main',body,quote()),/exhausted/);
});
