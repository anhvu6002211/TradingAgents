// Local disk and child processes; no API or MT5. The fixture never falls through to fetch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openProbe } from './astra-phase2-session.mjs';
import { probePlan } from './astra-phase2-plan.mjs';
import { fingerprint } from './astra-phase2-budget.mjs';

globalThis.fetch = () => { throw Error('network forbidden'); };
const plan = probePlan();
const model = plan[1].body.model;
const terms = JSON.stringify({model,currency:'VND',billing:'cache-subsets-reasoning-included',validUntilMs:4102444800000,
  capMicroVnd:500_000_000,quotes:plan.map(({role,body})=>({digest:fingerprint(role,body),tariffCeilingsVerified:true,
    extraMicroVnd:0,maxInput:8000,maxOutputIncludingReasoning:body?.max_tokens,maxCacheRead:400,maxCacheWrite:400,
    coversToolId64:true,rates:{input:600,output:3000,cacheRead:300,cacheWrite:1200}}))});
const approvedDigest = createHash('sha256').update(terms).digest('hex');
function open(directory,transport,provision=false) {
  return openProbe({terms,approvedDigest,provision,fixture:{directory,transport}});
}
const billing = {currency:'VND',extra_micro_vnd:0,total_micro_vnd:0};
const metadata = () => Response.json({billing,data:[{id:model,max_model_len:16384,max_input_tokens:10000,max_output_tokens:1024}]});
const usage = {prompt_tokens:100,completion_tokens:10,prompt_tokens_details:{cached_tokens:10,cache_write_tokens:5}};
function answer(i,options) {
  assert.equal(options.redirect,'error');
  const body = JSON.parse(options.body);
  const role = plan[i].role;
  let message;
  if (i%2) message = {tool_calls:[{...plan[i+1].body.messages[2].tool_calls[0],id:`probe_${i}`}]};
  else {
    assert.equal(body.messages[3].tool_call_id,`probe_${i-1}`);
    message = {content:role === 'main' ? 'FINAL_DECISION: {"symbol":"SIM","decision":"HOLD"}' :
      role === 'fx-trader-agent' ? body.messages[1].content.split('End with ').at(-1) :
      role === 'fx-risk-challenger' ? 'RISK_VERDICT: {"proposal_id":"sim_1","verdict":"REJECTED"}' :
      JSON.stringify({role,evidence:'fixture',uncertainty:'synthetic',as_of_utc:'2026-01-07T12:00:00Z'})};
  }
  return Response.json({model,usage,billing:{...billing,total_micro_vnd:90000},choices:[{message,finish_reason:i%2?'tool_calls':'stop'}]});
}
if (process.argv[2] === 'contend') {
  const session = open(process.argv[3],()=>{process.exit(41);}); // Die immediately after the reservation commits.
  await assert.rejects(session.send(0),/pending or duplicate/);
  session.close();
} else {
  const folders = [];
  const dir = () => {const path=mkdtempSync(join(tmpdir(),'astra-cap-')); folders.push(path);return path;};
  try {
    assert.throws(()=>openProbe({terms,approvedDigest}),/no verified live approval/);
    const path = dir();
    open(path,metadata,true).close();
    const race = () => new Promise((resolve,reject)=>{
      const p=spawn(process.execPath,[fileURLToPath(import.meta.url),'contend',path],{stdio:'inherit',env:{SystemRoot:process.env.SystemRoot}});
      p.once('error',reject);p.once('exit',resolve);
    });
    assert.deepEqual((await Promise.all([race(),race()])).sort(),[0,41]);
    const reopened = open(path,metadata);
    assert.equal(reopened.rows()[0].receipt,null);
    await assert.rejects(reopened.send(1),/pending/);
    assert.throws(()=>open(path,metadata,true),/EEXIST/);
    reopened.close();
    console.log('PASS: independent processes, crash after commit, restart refuses replay');
    for (const fail of [()=>{throw Error('timeout');},()=>new Response(null,{status:429}),()=>new Response(null,{status:403}),
      (_,opts)=>{const r=answer(1,opts);return r.json().then(data=>Response.json({...data,billing:undefined}));}]) {
      const folder = dir();const first=open(folder,metadata,true);await first.send(0);first.close();
      const s=open(folder,fail);await assert.rejects(s.send(1));s.close();
      const restart=open(folder,metadata);
      assert.ok(restart.rows()[1].hold>0 && restart.rows()[1].receipt===null);
      await assert.rejects(restart.send(1),/pending/);await assert.rejects(restart.send(2),/pending/);restart.close();
    }
    console.log('PASS: timeout, 429, 403, missing bill retain charged slot after restart');
    const folder=dir();let count=0;
    for (let i=0;i<19;i++) {
      const s=open(folder,(_,opts)=>{count++;return i ? answer(i,opts) : metadata();},i===0);
      const receipt=await s.send(i);
      assert.equal(receipt.billedMicroVnd,i ? 90000 : 0);
      if (i===18) await assert.rejects(s.send(19),/request limit/);
      s.close();
    }
    assert.equal(count,19);
    console.log('PASS: simulated 19 responses, exact four-way pricing and tool replay, 20th rejected');
  } finally {for(const path of folders) rmSync(path,{recursive:true,force:true});}
}
