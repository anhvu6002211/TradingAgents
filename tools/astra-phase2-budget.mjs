// Pure pricing and order checks. The isolated sender replays the durable ledger through
// these checks before committing the next hold. A simulation alone cannot authorize HTTP.
import { createHash } from 'node:crypto';
import { FOREX_AGENT_NAMES } from '../.forex-desk/full-astra-offline-build/forex/catalog.js';
export const model = 'jpt/gpt-6.3-astra';

const roles = ['main', ...FOREX_AGENT_NAMES];
const requireBound = (ok, reason) => { if (!ok) throw new Error(`BLOCKED: ${reason}`); };
function units(value) {
  requireBound(Number.isSafeInteger(value) && value >= 0, 'missing or unsafe billing bound');
  return BigInt(value);
}

// A quote is trusted evidence for these exact bytes, not a model response or chars/token
// estimate. It must bound ALL tokens (including template, hidden reasoning and cache),
// and all other fees including rounding, tax and charges on error, in micro-VND.
export function fingerprint(role, body) {
  const target = body === undefined ? 'GET /v1/models' : 'POST /v1/chat/completions';
  return createHash('sha256').update(JSON.stringify(['https://api.vilao.ai',target,role,body])).digest('hex');
}

export function reservation(role, body, quote) {
  requireBound(quote?.digest === fingerprint(role, body), 'missing or mismatched verified quote');
  return priceBound(body, quote);
}

// Arithmetic only. Never use as authorization: the probe checks the exact digest above;
// the one-shot launcher checks an independently pinned, all-payload envelope instead.
export function priceBound(body, quote) {
  requireBound(quote.tariffCeilingsVerified === true, 'unknown tariff or billing rules');
  let amount = units(quote.extraMicroVnd);
  if (body !== undefined) {
    const input = units(quote.maxInput);
    const output = units(quote.maxOutputIncludingReasoning);
    requireBound(input > 0n && output === BigInt(body.max_tokens), 'unverified input/output ceiling');
    // VND / million tokens = micro-VND / token. Use the higher tier even for short
    // prompts, and reserve cache costs additively, never assume a cache discount.
    amount += input * 1200n + output * 4500n + units(quote.maxCacheRead) * 300n
      + units(quote.maxCacheWrite) * 1200n;
  }
  return (amount * 110n + 99n) / 100n; // 10% contingency, rounded up per request
}

// Serial, single-use simulation. No refund or reuse of headroom after settlement.
// A timeout, missing bill, invalid result or any other error leaves the run stopped.
export function simulateBudget(capMicroVnd) {
  requireBound(roles.length === 9 && new Set(roles).size === 9, 'bad role list');
  const cap = units(capMicroVnd);
  requireBound(cap > 0n, 'no budget');
  let reserved = 0n, count = 0, stopped = false;
  return {
    reserve(role, body, quote) {
      requireBound(!stopped && count < 19, 'pending, stopped or exhausted');
      stopped = true;
      if (count === 0) {
        requireBound(role === 'metadata' && body === undefined, 'metadata must be first');
      } else {
        requireBound(role === roles[Math.floor((count - 1) / 2)] && body?.model === model &&
          body.max_tokens === (count % 2 ? 256 : 768), 'unexpected role, model or output limit');
      }
      const hold = reservation(role, body, quote);
      requireBound(reserved + hold <= cap, 'would exceed budget');
      reserved += hold;
      const number = ++count;
      let settled = false;
      return Object.freeze({number, hold, reserved, settle(billedMicroVnd) {
        requireBound(!settled, 'already settled');
        settled = true;
        requireBound(units(billedMicroVnd) <= hold, 'provider exceeded reservation');
        stopped = false;
      }});
    },
  };
}
