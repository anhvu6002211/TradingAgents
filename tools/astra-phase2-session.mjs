// Isolated Full Astra probe. No automatic startup, key lookup, retries or fallback to Desk.
// The approval digest must come from the operator, never from /models or a generated quote.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { singleExchange, price } from './astra-exchange.mjs';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { model, probePlan } from './astra-phase2-plan.mjs';
import { fingerprint, reservation } from './astra-phase2-budget.mjs';
import { readDecision } from '../.forex-desk/full-astra-offline-build/forex/entry-contract.js';

// Keep the mock-only profile and its launcher incapable of invoking the paid probe.
const profile = fileURLToPath(new URL('../.forex-desk/profiles/full-astra-probe', import.meta.url));
// No commercial terms or spend have been approved. Pin independently reviewed terms
// only after approval. Hashing a caller-supplied policy is NOT authorization.
const approvedLiveTerms = null;
const hash = text => createHash('sha256').update(text).digest('hex');
function check(ok, reason) { if (!ok) throw Error(`BLOCKED: ${reason}`); }
function n(value) {
  check(Number.isSafeInteger(value) && value >= 0, 'missing or invalid billing value');
  return BigInt(value);
}

function authorize(text, approvedDigest) {
  check(typeof text === 'string' && hash(text) === approvedDigest, 'approval missing or changed');
  const policy = JSON.parse(text);
  const plan = probePlan();
  check(policy.model === model && policy.currency === 'VND' && policy.billing === 'cache-subsets-reasoning-included'
    && n(policy.validUntilMs) > BigInt(Date.now()) && n(policy.capMicroVnd) > 0n, 'untrusted or expired terms');
  check(plan.length === 19 && policy.quotes?.length === 19, 'expected all 19 bounds');
  let total = 0n;
  for (const [i, step] of plan.entries()) {
    const q = policy.quotes[i];
    // For tool continuations the signed input bounds must cover every allowed tool ID.
    if (i && i % 2 === 0) check(q.coversToolId64 === true, 'unknown tool replay overhead');
    const hold = reservation(step.role,step.body,q);
    if (i) {
      for (const [key,limit] of Object.entries({input:1200,output:4500,cacheRead:300,cacheWrite:1200})) {
        check(n(q.rates?.[key]) > 0n && n(q.rates[key]) <= BigInt(limit), 'missing price or rate outside ceiling');
      }
    }
    step.hold = Number(hold);
    total += hold;
  }
  check(total <= n(policy.capMicroVnd), 'insufficient approved cap for 19 reservations');
  return {policy,plan,total};
}

function verifyMessage(i,step,reply) {
  if (!i) {
    const entries = reply.data?.filter(m => m.id === model);
    check(entries?.length === 1, 'model identity');
    const m = entries[0];
    for (const key of ['max_model_len','max_input_tokens','max_output_tokens']) check(n(m[key]) > 0n,'metadata');
    return {window:m.max_model_len,input:m.max_input_tokens,output:m.max_output_tokens};
  }
  check(reply.model === model && reply.choices?.length === 1, 'model or choice mismatch');
  const {message,finish_reason:finish} = reply.choices[0];
  if (i % 2) {
    const call = message.tool_calls?.[0];
    check(finish === 'tool_calls' && message.tool_calls.length === 1 && call.type === 'function'
      && call.function.name === 'read_fixture' && typeof call.id === 'string' && /^[\w-]{1,64}$/.test(call.id)
      && JSON.stringify(JSON.parse(call.function.arguments)) === '{"symbol":"SIM"}', 'unexpected tool request');
    return {toolId:call.id};
  }
  const text = message.content;
  check(finish === 'stop' && !message.tool_calls?.length && typeof text === 'string','incomplete verdict');
  if (step.role === 'main') check(readDecision(text,'SIM','FINAL_DECISION')?.decision === 'HOLD','veto ignored');
  else if (step.role === 'fx-trader-agent') {
    const p = readDecision(text,'SIM','TRADER_PROPOSAL');
    const expected = readDecision(step.body.messages[1].content.split('End with ').at(-1),'SIM','TRADER_PROPOSAL');
    check(p && JSON.stringify(p) === JSON.stringify(expected),'altered proposal');
  } else if (step.role === 'fx-risk-challenger') {
    const line = text.trim().split(/\r?\n/).at(-1);
    check((text.match(/RISK_VERDICT/g) ?? []).length === 1 && /^RISK_VERDICT:\s*\{/.test(line),'ambiguous verdict');
    const verdict = JSON.parse(line.slice('RISK_VERDICT:'.length));
    check(Object.keys(verdict).length === 2 && verdict.proposal_id === 'sim_1' && verdict.verdict === 'REJECTED','expected veto');
  } else {
    const report = JSON.parse(text);
    check(report.role === step.role && report.evidence && report.uncertainty && Number.isFinite(Date.parse(report.as_of_utc)), 'invalid report');
  }
  return {passed:true};
}

// Provision once, separately from opening. An absent, truncated, changed or pending
// ledger can never be silently re-initialized by a sender. No keys/prompts in SQLite.
export function openProbe({terms,approvedDigest,provision=false,fixture}) {
  if (!fixture) {
    check(approvedLiveTerms !== null && approvedDigest === approvedLiveTerms, 'no verified live approval');
    check((process.env.MT5_TRADING_ENABLED ?? '0') === '0','unsafe environment');
  }
  const {policy,plan,total} = authorize(terms,approvedDigest);
  const dir = fixture ? resolve(fixture.directory) : profile;
  check(realpathSync(dir) === dir && (!fixture || dir !== profile), 'invalid profile');
  const file = join(dir,'phase2-reservations.sqlite');
  if (provision) closeSync(openSync(file,'wx',0o600));
  const info = lstatSync(file);
  check(info.isFile() && info.nlink === 1 && !info.isSymbolicLink(),'invalid ledger');
  const db = new DatabaseSync(file);
  function transact(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
    if (provision) transact(()=>{
      db.exec(`CREATE TABLE budget(id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL, used INTEGER NOT NULL, next INTEGER NOT NULL) STRICT;
        CREATE TABLE requests(seq INTEGER PRIMARY KEY, role TEXT, digest TEXT, hold INTEGER, receipt TEXT) STRICT;`);
      db.prepare('INSERT INTO budget VALUES(1,?,0,0)').run(approvedDigest);
    });
    check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok','damaged ledger');
    check(db.prepare('SELECT digest FROM budget WHERE id=1').get()?.digest === approvedDigest,'ledger policy mismatch');
  } catch (error) { db.close(); throw error; }
  const rows = () => db.prepare('SELECT * FROM requests ORDER BY seq').all();
  async function send(i) {
    const step = plan[i], q = policy.quotes[i];
    check(Number.isInteger(i) && i >= 0 && i < 19,'request limit');
    const key = fixture ? null : process.env.TRADINGAGENTS_MODEL_API_KEY;
    check(fixture ? typeof fixture.transport === 'function' : !!key?.trim(),'missing transport');
    const url = `https://api.vilao.ai/v1/${i ? 'chat/completions' : 'models'}`;
    const wire = transact(()=>{
      const state = db.prepare('SELECT * FROM budget WHERE id=1').get();
      const prior = rows();
      check(state?.digest === approvedDigest && state.next === i && prior.length === i && prior.every((r,j)=>
        r.seq === j && r.role === plan[j].role && r.hold === plan[j].hold && r.receipt !== null), 'pending or duplicate slot');
      check(state.used === prior.reduce((s,r)=>s+r.hold,0) && n(state.used)+n(step.hold) <= n(policy.capMicroVnd),'budget mismatch');
      const body = structuredClone(step.body);
      if (i) {
        const limits = JSON.parse(prior[0].receipt).result;
        check(q.maxInput <= limits.input && body.max_tokens <= limits.output && q.maxInput+body.max_tokens <= limits.window,'model limits');
        if (!(i%2)) {
          const id = JSON.parse(prior[i-1].receipt).result.toolId;
          check(typeof id === 'string' && /^[\w-]{1,64}$/.test(id),'missing tool proof');
          body.messages[2].tool_calls[0].id = body.messages[3].tool_call_id = id;
        }
      }
      check(policy.validUntilMs > Date.now(),'expired approval');
      db.prepare('INSERT INTO requests VALUES(?,?,?,?,NULL)').run(i,step.role,fingerprint(step.role,body),step.hold);
      db.prepare('UPDATE budget SET used=used+?,next=next+1 WHERE id=1').run(step.hold);
      return JSON.stringify(body);
    });
    // A committed pending row blocks every other caller, even on timeout or process exit.
    const started = performance.now();
    const signal = AbortSignal.timeout(60000);
    const options = {method:i?'POST':'GET',body:wire,redirect:'error',signal,
      headers:{'Content-Type':'application/json',...(key ? {Authorization:`Bearer ${key}`} : {})}};
    check(policy.validUntilMs > Date.now(),'expired approval');
    // Native fetch may resend transient responses internally. Use a single HTTP/1.1
    // exchange with no shared sockets, redirect following, or implicit retry.
    const response = fixture ? await fixture.transport(url,options) : await singleExchange(url,options);
    check(response.status === 200 && !response.redirected,'HTTP error, no retry');
    const reply = await response.json();
    const result = verifyMessage(i,step,reply);
    const u = reply.usage;
    const usage = i ? {input:u?.prompt_tokens,output:u?.completion_tokens,cacheRead:u?.prompt_tokens_details?.cached_tokens,
      cacheWrite:u?.prompt_tokens_details?.cache_write_tokens,extraMicroVnd:reply.billing?.extra_micro_vnd} : null;
    const actual = i ? price(usage,q.rates,q) : n(reply.billing?.extra_micro_vnd);
    check(actual <= n(step.hold) && (i || actual <= n(q.extraMicroVnd)) && reply.billing?.currency === 'VND'
      && actual === n(reply.billing.total_micro_vnd),'unknown or inconsistent bill');
    const receipt = {usage,billedMicroVnd:Number(actual),latencyMs:Math.round(performance.now()-started),result};
    transact(()=>check(db.prepare('UPDATE requests SET receipt=? WHERE seq=? AND receipt IS NULL').run(JSON.stringify(receipt),i).changes === 1,'settlement mismatch'));
    return receipt;
  }
  return {send,rows,maximumMicroVnd:Number(total),close:()=>db.close()};
}
