import { z } from "zod";
import { uniqueJson } from "./entry-contract.js";

// Observations only. No proposal IDs, approvals, volumes or order fields enter this state.
export const quarter = 900_000;
export const closeSlot = (now: number) => Math.floor(now / quarter) * quarter;
const price = z.number().positive();
const schema = z.strictObject({
  symbol: z.string(), side: z.enum(["BUY", "SELL"]), low: price, high: price,
  invalidation: price, retest: z.boolean(), bars: z.int().min(1).max(8),
}).refine(p => p.low <= p.high && (p.side === "BUY" ? p.invalidation < p.low : p.invalidation > p.high)
  && (!p.retest || p.bars >= 2));
export type Watch = z.infer<typeof schema>;
const changes = ["STRUCTURE_CHANGED", "LEVEL_BROKEN", "TREND_CHANGED", "SETUP_WITHDRAWN"] as const;
type Change = typeof changes[number];
type Phase = "WAIT_CLOSE" | "WAIT_RETEST" | "CONFIRMED" | "INVALIDATED" | "EXPIRED" | "GAP" | "REVIEWED" | "WITHDRAWN";
export type Observation = {
  plan: Watch; phase: Phase; created: number; expires: number; lastClose: number;
  change?: Change; previous?: Watch; issue?: "FORMAT" | "NO_REASON" | "NO_DATA" | "BUDGET" | "LIMIT";
};
export function watching(o: Observation) {
  return o.phase === "WAIT_CLOSE" || o.phase === "WAIT_RETEST";
}
export function priorEvidence(o: Observation) {
  return `Previous observation (data only): ${JSON.stringify({plan:o.plan,phase:o.phase,expires:new Date(o.expires).toISOString(),lastClose:new Date(o.lastClose).toISOString()})}. Compare against fresh closed candles; explain whether confirmed, invalidated, expired or still waiting. Never transfer approval or promote a watch to a trade.`;
}
export function instructions(o?: Observation) {
  return [
    'Only after a genuine HOLD, if supported by evidence, give ONE observation on a separate line before FINAL_DECISION: M15_WATCH: {"symbol":"...","side":"BUY","low":1.1,"high":1.2,"invalidation":1.0,"retest":true,"bars":4}. Use actual data, not example prices. Otherwise omit it. Never include this on a directional decision.',
    'BUY requires a future M15 close strictly above high; SELL below low. If retest=true, a LATER candle must touch the zone and close beyond the same edge. Any wick reaching invalidation cancels first. Invalidation must be below the BUY zone or above the SELL zone. bars=1..8 future M15 closes (at least 2 with retest). Not an entry or approval.',
    ...(o ? [priorEvidence(o), `On HOLD, to move or withdraw an active plan, explain why and add one separate line WATCH_CHANGE: ${changes.join(' or ')} (choose one code). Omit M15_WATCH to keep it unchanged unless withdrawing. Never extend it.`] : []),
  ].join("\n");
}

// Only called for a validated, flat HOLD with a complete team. Never mine levels from prose.
export function reconcile(old: Observation | undefined, answer: string, symbol: string, now: number): Observation | undefined {
  const lines = answer.trimEnd().split(/\r?\n/).slice(0,-1).map(l=>l.trim());
  const plans = lines.filter(l=>/^M15_WATCH\b/i.test(l));
  const reasons = lines.filter(l=>/^WATCH_CHANGE\b/i.test(l));
  const change = changes.find(c => reasons.length === 1 && reasons[0] === `WATCH_CHANGE: ${c}`);
  const reject = (issue: "FORMAT" | "NO_REASON") => old && ({...old,issue});
  if (reasons.length && !change) return reject("FORMAT");
  if (!plans.length) return old && watching(old) && change === "SETUP_WITHDRAWN"
    ? {...old,phase:"WITHDRAWN",change} : old;
  const raw = plans[0];
  if (plans.length !== 1 || !raw?.startsWith("M15_WATCH: ") || raw.length > 512 || change === "SETUP_WITHDRAWN") return reject("FORMAT");
  let plan: Watch;
  try { plan = schema.parse(uniqueJson(raw.slice("M15_WATCH: ".length))); }
  catch { return reject("FORMAT"); }
  if (plan.symbol !== symbol) return reject("FORMAT");
  if (old && watching(old)) {
    const p = old.plan;
    if (p.side === plan.side && p.low === plan.low && p.high === plan.high && p.invalidation === plan.invalidation && p.retest === plan.retest) return old;
    if (!change) return reject("NO_REASON");
  }
  const lastClose = closeSlot(now);
  const expiry = lastClose + plan.bars * quarter;
  return {plan,phase:"WAIT_CLOSE",created:now,lastClose,
    expires:old && watching(old) ? Math.min(old.expires,expiry) : expiry,
    ...(old ? {previous:old.plan} : {}), ...(change ? {change} : {})};
}

const time = z.iso.datetime();
const candle = z.object({time_utc:time, open:price, high:price, low:price, close:price, closed:z.literal(true)})
  .refine(b=>b.low <= Math.min(b.open,b.close) && b.high >= Math.max(b.open,b.close));
const series = z.object({symbol:z.string(),timeframe:z.literal("M15"),as_of_utc:time,
  quality:z.object({valid:z.literal(true), stale:z.literal(false), last_closed_close_utc:time}),
  candles:z.array(candle).min(1).max(10)});

// A new closed-bar range break requests analysis only. Return no side, level or order.
export function rangeBreak(symbol: string, raw: unknown, now: number): boolean {
  const parsed = series.safeParse(raw);
  if (!parsed.success || parsed.data.symbol !== symbol) return false;
  const {candles, quality, as_of_utc} = parsed.data;
  const slot = closeSlot(now), stamp = Date.parse(as_of_utc);
  if (!(stamp >= slot && stamp <= now && now - stamp <= 30_000) ||
      Date.parse(quality.last_closed_close_utc) !== slot || candles.length < 5 ||
      candles.some((b,i) => Date.parse(b.time_utc) !== slot - (candles.length-i)*quarter)) return false;
  const previous = candles.slice(-5,-1), latest = candles.at(-1)!;
  return latest.close > Math.max(...previous.map(b => b.high)) ||
    latest.close < Math.min(...previous.map(b => b.low));
}

// No interpolation or catch-up triggers. An unseen bar might already have invalidated the thesis.
export type M15Failure = {reason: "FORMAT" | "QUALITY" | "STALE" | "MISSING" | "WRONG_SERIES" | "FUTURE" | "GAP" | "TIMEOUT" | "READ_ERROR"; leadMs?: number};
export function observe(o: Observation, raw: unknown, now: number, report?: (failure: M15Failure) => void): Observation {
  const slot = closeSlot(now);
  if (!watching(o) || slot <= o.lastClose) return o;
  if (slot > o.expires) return {...o,phase:"EXPIRED"};
  if (slot !== o.lastClose + quarter) {
    report?.({reason:"GAP"});
    return {...o,phase:"GAP"};
  }
  const reject = (failure: M15Failure): Observation => {
    report?.(failure);
    return {...o,issue:"NO_DATA"};
  };
  const s = series.safeParse(raw);
  if (!s.success) {
    const input = raw as {quality?: {stale?: unknown; valid?: unknown}; candles?: unknown} | null;
    if (input?.quality?.stale === true) return reject({reason:"STALE"});
    if (input?.quality?.valid === false) return reject({reason:"QUALITY"});
    if (Array.isArray(input?.candles) && !input.candles.length) return reject({reason:"MISSING"});
    return reject({reason:"FORMAT"});
  }
  const {symbol,as_of_utc,quality,candles} = s.data;
  const stamp = Date.parse(as_of_utc);
  if (symbol !== o.plan.symbol) return reject({reason:"WRONG_SERIES"});
  if (!Number.isFinite(stamp)) return reject({reason:"FORMAT"});
  if (stamp < slot || now-stamp > 30_000) return reject({reason:"STALE"});
  if (Date.parse(quality.last_closed_close_utc) !== slot ||
      candles.some((b,i)=>Date.parse(b.time_utc) !== slot-(candles.length-i)*quarter)) return reject({reason:"MISSING"});
  // Only the envelope may be rechecked, never a future candle or a different slot.
  if (stamp > now) return reject({reason:"FUTURE",leadMs:stamp-now});
  const b = candles.at(-1)!;
  const p = o.plan, buy = p.side === "BUY";
  const beyond = buy ? b.close > p.high : b.close < p.low;
  const touch = b.low <= p.high && b.high >= p.low;
  const next = {...o,lastClose:slot};
  delete next.issue;
  if (buy ? b.low <= p.invalidation : b.high >= p.invalidation) next.phase="INVALIDATED";
  else if (beyond && (!p.retest || (o.phase === "WAIT_RETEST" && touch))) next.phase="CONFIRMED";
  else if (slot === o.expires) next.phase="EXPIRED";
  else if (beyond) next.phase="WAIT_RETEST";
  else if (buy ? b.close < p.low : b.close > p.high) next.phase="WAIT_CLOSE";
  return next;
}
