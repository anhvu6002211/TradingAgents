import { createHash } from 'node:crypto';
import { closeSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { model, reservation, fingerprint, priceBound } from './astra-phase2-budget.mjs';
import { price } from './astra-exchange.mjs';
import { FOREX_AGENT_NAMES } from '../.forex-desk/full-astra-offline-build/forex/catalog.js';

export const feeds = new Map([
  ['calendar','https://nfs.faireconomy.media/ff_calendar_thisweek.json'],
  ['cot','https://www.cftc.gov/dea/newcot/FinFutWk.txt'],
]);
// Ordered maximum. The Challenger skips its tool turn for a Trader HOLD.
const slots = ['calendar','cot','metadata','main',...FOREX_AGENT_NAMES,'fx-risk-challenger','main'];
const limit = i => i === 3 || i === 11 ? 256 : 768;
export function requireSafe(ok, code) { if (!ok) throw new Error(code); }
const whole = n => Number.isSafeInteger(n) && n >= 0;
const hash = text => createHash('sha256').update(text).digest('hex');

// Illustrative cost only. Never feed an estimate into reservation() or openCycle().
export function estimateCycle(p) {
  requireSafe(p.status === 'ESTIMATE_ONLY' && p.model === model && p.currency === 'VND' &&
    p.tariffCeilingsVerified === false && p.quotes?.length === 0, 'INVALID_ESTIMATE');
  const {standard, longContext} = p.ratesVndPerMillionTokens;
  const input = p.assumptions.inputTokensPerChat;
  const margin = p.assumptions.contingencyPercent;
  requireSafe([input,margin,standard.input,standard.output,longContext.input,longContext.output,
    longContext.cacheRead,longContext.cacheWrite].every(whole) && input > 0,'INVALID_ESTIMATE');
  let base = 0n, buffered = 0n, output = 0;
  for (let i=3; i<slots.length; i++) {
    const out = limit(i);
    output += out;
    base += BigInt(input)*BigInt(standard.input) + BigInt(out)*BigInt(standard.output);
    const high = BigInt(input)*(BigInt(longContext.input)+BigInt(longContext.cacheRead)+BigInt(longContext.cacheWrite))
      + BigInt(out)*BigInt(longContext.output);
    buffered += (high*(100n+BigInt(margin))+99n)/100n;
  }
  return {chatRequests:slots.length-3, inputTokens:input*(slots.length-3), outputTokens:output,
    standardMicroVnd:base, bufferedMicroVnd:buffered};
}

// A wire-size envelope is admissible ONLY with independent coverage of every request
// in it (including template, cache, failure fees and reasoning), never bytes/token math.
export function verifyTerms(text, pin, symbol) {
  requireSafe(typeof text === 'string' && hash(text) === pin, 'APPROVAL_LOCKED');
  const p = JSON.parse(text);
  requireSafe((p.status === undefined || p.status === 'VERIFIED') &&
    (p.tariffCeilingsVerified === undefined || p.tariffCeilingsVerified === true) &&
    p.assumptions === undefined && (p.unverified === undefined || (Array.isArray(p.unverified) && !p.unverified.length)),
    'BILLING_UNVERIFIED');
  requireSafe(p.scope === 'full-astra-once-v1' && p.symbol === symbol && p.model === model &&
    p.billing === 'cache-subsets-reasoning-included' && p.currency === 'VND' &&
    whole(p.validUntilMs) && p.validUntilMs > Date.now() && whole(p.capMicroVnd) &&
    p.capMicroVnd > 0 && p.capMicroVnd <= 500_000_000 && p.quotes?.length === slots.length,
    'INVALID_TERMS');
  let total = 0n;
  for (const [i,role] of slots.entries()) {
    const q = p.quotes[i];
    requireSafe(q?.role === role && q.tariffCeilingsVerified === true && whole(q.extraMicroVnd), 'QUOTE');
    if (i < 2) {
      requireSafe(q.url === feeds.get(role) && q.extraMicroVnd === 0,'FEED_TERMS');
      continue;
    }
    if (i === 2) { total += reservation(role, undefined, q); continue; }
    requireSafe(q.coversAllBodiesWithinBytes === true && whole(q.maxWireBytes) && q.maxWireBytes > 0 &&
      q.maxOutputIncludingReasoning === limit(i) && whole(q.maxInput) && q.maxInput > 0 &&
      whole(q.maxCacheRead) && whole(q.maxCacheWrite), 'UNVERIFIED_ENVELOPE');
    for (const [name,ceiling] of Object.entries({input:1200,output:4500,cacheRead:300,cacheWrite:1200})) {
      const rate = q.rates?.[name];
      requireSafe(whole(rate) && rate > 0 && rate <= ceiling,'RATE');
    }
    total += bound(role,{max_tokens:limit(i)},q);
  }
  requireSafe(total <= BigInt(p.capMicroVnd),'CAP');
  return p;
}
function bound(role,body,q) {
  requireSafe(q.role === role && q.coversAllBodiesWithinBytes === true,'UNVERIFIED_ENVELOPE');
  return priceBound(body,q);
}

// No reopen/resume path. A damaged, existing, pending or even empty file burns this
// one-shot slot. No request text, keys, account information or model responses on disk.
export function openCycle({directory,terms,pin,symbol,exchange,notify,signal,tokenLimit,payAsYouGo = false}) {
  // PAYG is a separate explicit mode, not a verified or budget-capped quote.
  const policy = payAsYouGo === true ? null : verifyTerms(terms,pin,symbol);
  const payg = policy === null;
  requireSafe(Number.isSafeInteger(tokenLimit) && tokenLimit > 0,'CONTEXT_OR_TOKEN_LIMIT');
  requireSafe(realpathSync(directory) === directory,'PROFILE');
  const file = join(directory,'once.sqlite');
  closeSync(openSync(file,'wx',0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;
      CREATE TABLE requests(seq INTEGER PRIMARY KEY, role TEXT, digest TEXT, hold INTEGER, billed INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, http_status INTEGER) STRICT;
      CREATE TABLE cycle(pin TEXT, symbol TEXT NOT NULL, mode TEXT NOT NULL) STRICT;`);
    db.prepare('INSERT INTO cycle VALUES(?,?,?)').run(payg ? null : pin,symbol,payg ? 'PAYG' : 'VERIFIED');
  } catch (e) { db.close(); throw e; }
  let cursor = 0, locked = false, limits, tokens = 0;
  const usage = {inputTokens:0,outputTokens:0};
  const totals = () => db.prepare(`SELECT count(*) requests, coalesce(sum(hold),0) reservedMicroVnd,
    coalesce(sum(billed),0) billedMicroVnd, count(*)-count(billed) pending,
    count(*)-count(http_status) inFlight FROM requests`).get();
  const value = n => whole(n) ? n : null;
  const recordReceipt = db.prepare(`UPDATE requests SET billed=?, input_tokens=?, output_tokens=?,
    cache_read_tokens=?, cache_write_tokens=?, http_status=? WHERE seq=?`);
  const active = () => requireSafe(!signal.aborted && (payg || Date.now() < policy.validUntilMs),'EXPIRED');
  async function send(role,body) {
    requireSafe(!locked,'STOPPED');
    locked = true;
    active();
    if (cursor === 12 && role === 'main') cursor++;
    const i = cursor, q = policy?.quotes[i];
    requireSafe(slots[i] !== undefined && role === slots[i], 'ROLE_ORDER');
    const wire = JSON.stringify(body);
    const url = feeds.get(role) ?? `https://api.vilao.ai/v1/${i === 2 ? 'models' : 'chat/completions'}`;
    if (i <= 2) requireSafe(body === undefined,'GET_ONLY');
    else {
      requireSafe(body?.model === model && body.max_tokens === limit(i),'CONTEXT_OR_TOKEN_LIMIT');
      if (payg) {
        // Request-size guard, not a tokenizer or a pricing estimate. Check actual
        // reported tokens before allowing a subsequent request.
        requireSafe(Buffer.byteLength(wire) <= 90_000 && tokens + body.max_tokens < tokenLimit &&
          (!whole(limits?.max_output_tokens) || body.max_tokens <= limits.max_output_tokens),'CONTEXT_OR_TOKEN_LIMIT');
      } else {
        requireSafe(Buffer.byteLength(wire) <= q.maxWireBytes && q.maxInput <= limits.max_input_tokens &&
          body.max_tokens <= limits.max_output_tokens && q.maxInput + body.max_tokens <= limits.max_model_len &&
          tokens + q.maxInput + body.max_tokens <= tokenLimit,'CONTEXT_OR_TOKEN_LIMIT');
      }
    }
    const hold = payg ? null : i < 2 ? 0n : i === 2 ? reservation(role,undefined,q) : bound(role,body,q);
    db.exec('BEGIN IMMEDIATE');
    try {
      const state = totals();
      requireSafe(state.requests < 19 && !state.inFlight,'REQUEST_LIMIT');
      if (!payg) requireSafe(!state.pending && BigInt(state.reservedMicroVnd)+hold <= BigInt(policy.capMicroVnd),'CAP');
      db.prepare('INSERT INTO requests(seq,role,digest,hold) VALUES(?,?,?,?)').run(i,role,i < 2 ? hash(url) : fingerprint(role,body),hold);
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    notify(role,payg ? 'RECORDED' : 'RESERVED',totals());
    active();
    const timeout = AbortSignal.any([signal,AbortSignal.timeout(i < 2 ? 15000 : 60000)]);
    const response = await exchange(url,{method:i <= 2 ? 'GET':'POST',body:wire,signal:timeout});
    if (payg) {
      let reply;
      try { reply = i < 2 ? await response.text() : await response.json(); }
      finally {
        const b = reply?.billing, u = reply?.usage;
        const billed = i < 2 ? 0 : b?.currency === 'VND' ? value(b.total_micro_vnd) : null;
        const input = value(u?.prompt_tokens), output = value(u?.completion_tokens);
        const cached = value(u?.prompt_tokens_details?.cached_tokens), written = value(u?.prompt_tokens_details?.cache_write_tokens);
        requireSafe(recordReceipt.run(billed,input,output,cached,written,value(response.status),i).changes === 1,'SETTLEMENT');
        usage.inputTokens += input ?? 0;
        usage.outputTokens += output ?? 0;
        tokens = usage.inputTokens + usage.outputTokens;
        notify(role,billed === null ? 'BILL_UNKNOWN' : 'RECORDED_USAGE',totals(),
          {requestUsage:{input,output,cached,written,billedMicroVnd:billed}});
      }
      requireSafe(response.status === 200 && !response.redirected && !timeout.aborted,'HTTP');
      if (i === 2) {
        const entries = Array.isArray(reply?.data) ? reply.data.filter(x => x?.id === model) : [];
        requireSafe(entries.length === 1,'MODEL_LIMITS');
        limits = entries[0];
      } else if (i > 2) {
        requireSafe(reply?.model === model && reply.choices?.length === 1,'MODEL');
        requireSafe(whole(reply.usage?.prompt_tokens) && reply.usage.prompt_tokens > 0 &&
          whole(reply.usage?.completion_tokens) && tokens <= tokenLimit,'USAGE_OR_TOKEN_LIMIT');
      }
      active();
      cursor++; locked = false;
      return reply;
    }
    requireSafe(response.status === 200 && !response.redirected && !timeout.aborted,'HTTP');
    const reply = i < 2 ? await response.text() : await response.json();
    let billed = 0n;
    if (i >= 2) {
      const b = reply.billing, u = reply.usage;
      requireSafe(b?.currency === 'VND' && whole(b.total_micro_vnd) && whole(b.extra_micro_vnd),'BILL_UNKNOWN');
      if (i === 2) {
        requireSafe(b.extra_micro_vnd <= q.extraMicroVnd,'METADATA_COST');
        billed = BigInt(b.extra_micro_vnd);
        const entries = reply.data?.filter(x => x.id === model);
        requireSafe(entries?.length === 1 && ['max_model_len','max_input_tokens','max_output_tokens'].every(k =>
          whole(entries[0][k]) && entries[0][k] > 0),'MODEL_LIMITS');
        limits = entries[0];
      } else {
        requireSafe(reply.model === model && reply.choices?.length === 1,'MODEL');
        billed = price({input:u?.prompt_tokens,output:u?.completion_tokens,cacheRead:u?.prompt_tokens_details?.cached_tokens,
          cacheWrite:u?.prompt_tokens_details?.cache_write_tokens,extraMicroVnd:b.extra_micro_vnd},q.rates,q);
        usage.inputTokens += u.prompt_tokens;
        usage.outputTokens += u.completion_tokens;
        tokens = usage.inputTokens + usage.outputTokens;
      }
      requireSafe(billed <= hold && billed === BigInt(b.total_micro_vnd),'BILL_MISMATCH');
    }
    active();
    const u = reply?.usage;
    requireSafe(recordReceipt.run(billed,value(u?.prompt_tokens),value(u?.completion_tokens),
      value(u?.prompt_tokens_details?.cached_tokens),value(u?.prompt_tokens_details?.cache_write_tokens),response.status,i).changes === 1,'SETTLEMENT');
    notify(role,'SETTLED',totals());
    cursor++; locked = false;
    return reply;
  }
  return {send,totals,usage,close:()=>db.close()};
}
