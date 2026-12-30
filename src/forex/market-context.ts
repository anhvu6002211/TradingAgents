import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { challengerApproves, type AiDecision } from "./entry-contract.js";
import type { Mt5Caller } from "./mt5-tools.js";

const price = z.number().positive();
const time = z.iso.datetime();
const quoteLifetimeMs = 30_000;
// Bridge timestamps can lead the Desk clock by a few ms (observed M15 samples 4-5 ms
// ahead). The final-quote gate tolerates the same 100 ms envelope the tick path uses;
// anything beyond that is still a future quote and holds. Staleness is unchanged.
export const clockSkewMs = 100;
const closedFrame = z.object({
  quality: z.object({ valid: z.literal(true), stale: z.literal(false), last_closed_close_utc: time }),
});
const finalSnapshot = z.object({
  symbol: z.string(),
  analysis_allowed: z.literal(true),
  as_of_utc: time,
  tick: z.object({ fresh: z.literal(true), time_utc: time, bid: price, ask: price }),
  timeframes: z.object({ H4: closedFrame, H1: closedFrame, M15: closedFrame }),
});
const regime = z.enum(["TRENDING_UP", "TRENDING_DOWN", "RANGING", "VOLATILE", "UNCLEAR"]);
const frame = z.strictObject({ regime, as_of_utc: time });
const unavailable = z.strictObject({ status: z.literal("UNAVAILABLE") });
const profile = z.discriminatedUnion("status", [
  unavailable,
  z.strictObject({ status: z.literal("PARTIAL"), tick_volume_profile: unavailable }),
  z.strictObject({
    status: z.literal("OK"),
    tick_volume_profile: z
      .strictObject({
        status: z.literal("OK"),
        val: z.number().nonnegative(),
        poc: z.number().nonnegative(),
        vah: z.number().nonnegative(),
      })
      .refine((p) => p.val <= p.poc && p.poc <= p.vah),
  }),
]);
const gap = z.int().min(0).max(1999);
const watch = z.strictObject({
  kind: z.enum(["TREND_PULLBACK", "BREAKOUT_RETEST", "RANGE_REVERSAL", "VWAP_REVERSION", "LIQUIDITY_SWEEP"]),
  status: z.literal("WATCHLIST"),
  side: z.enum(["LONG", "SHORT"]),
  timeframe: z.literal("M15"),
  as_of_utc: time,
  trigger: price,
  invalidation: price,
  stop: price,
  evidence: z.enum([
    "COUNTER_BAR_RECLAIMED",
    "PRIOR_BREAK_LEVEL_HELD",
    "OUTER_FIFTH_RECLAIMED",
    "RETURN_TOWARD_PRIOR_VWAP",
    "WICK_OUTSIDE_CLOSE_INSIDE",
  ]),
});
const gapDetail = z.strictObject({
  kind: z.enum(["MISSING_BARS", "WEEKEND_GAP", "SESSION_BREAK"]),
  missing: z.int().min(0).max(1999), from_utc: time, to_utc: time,
});
const gapDetails = z.strictObject({H4:z.array(gapDetail).max(32),H1:z.array(gapDetail).max(32),M15:z.array(gapDetail).max(32)});
const schema = z.strictObject({
  schema_version: z.literal(1),
  status: z.literal("OK"),
  symbol: z.string().regex(/^[A-Za-z0-9._#-]{3,32}$/),
  source: z.literal("market_analysis"),
  as_of_utc: time,
  expires_utc: time,
  quality: z.strictObject({
    closed_candles_only: z.literal(true),
    volume_type: z.literal("broker_tick_volume"),
    real_order_flow_available: z.literal(false),
    gaps: z.strictObject({ H4: gap, H1: gap, M15: gap }),
    gap_details: gapDetails.optional(),
  }),
  regime: z.strictObject({
    H4: frame,
    H1: frame,
    M15: frame,
    alignment: z.union([regime, z.literal("MIXED")]),
  }),
  m15_profile: profile,
  m15_tick_vwap: price.nullable(),
  watchlist: z.array(watch).max(5),
  sessions: z.strictObject({ previous_utc_day: profile, current_utc_day: profile }),
});
export type MarketContext = z.infer<typeof schema>;

/**
 * Discontinuities that actually block analysis, per timeframe. quality.gaps counts every
 * break in the candle series, including scheduled weekend closes and daily session breaks
 * that the bridge already classified in gap_details. A break explained as WEEKEND_GAP or
 * SESSION_BREAK is not missing data and must not block analysis or proposals. Only
 * MISSING_BARS entries block. When gap_details is absent or does not account for every
 * counted break, the evidence is incomplete and every break keeps blocking (fail closed).
 * Candles are never interpolated.
 */
export function blockingGaps(context: MarketContext): Record<"H4" | "H1" | "M15", number> {
  const { gaps, gap_details } = context.quality;
  const blocking = { ...gaps };
  for (const tf of ["H4", "H1", "M15"] as const) {
    const details = gap_details?.[tf];
    if (details && details.length === gaps[tf]) {
      blocking[tf] = details.filter((d) => d.kind === "MISSING_BARS").length;
    }
  }
  return blocking;
}

const frameSeconds = { H4: 14400, H1: 3600, M15: 900 } as const;
const frames = ["H4", "H1", "M15"] as const;

type QuoteCheck =
  | { ok: true; asOf: number; expiresAt: number }
  | { ok: false; retry: boolean; reason: string };

/** Never reuse a failed quote. A retry must pass all checks against the original H4/H1. */
export function checkFinalQuote(raw: unknown, initial: MarketContext, now: number): QuoteCheck {
  const reject = (reason: string, retry = false): QuoteCheck => ({ ok: false, reason, retry });
  if (raw == null) return reject("Bridge không trả về báo giá cuối.", true);
  const parsed = finalSnapshot.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "analysis_allowed") return reject("Bridge không cho phép phân tích tại thời điểm xác nhận giá.");
    if (field === "timeframes") return reject("Dữ liệu nến cuối bị thiếu, lỗi hoặc quá hạn.");
    return reject("Báo giá cuối thiếu hoặc sai dữ liệu.");
  }
  const { symbol, tick, as_of_utc, timeframes } = parsed.data;
  const asOf = Date.parse(as_of_utc);
  const tickAt = Date.parse(tick.time_utc);
  const expiresAt = tickAt + quoteLifetimeMs;
  if (symbol !== initial.symbol) return reject("Báo giá cuối không đúng mã.");
  if (tick.ask < tick.bid) return reject("Báo giá cuối có Ask thấp hơn Bid.");
  if (!(Date.parse(initial.as_of_utc) <= asOf && tickAt <= asOf + clockSkewMs &&
      tickAt <= now + clockSkewMs && asOf <= now + clockSkewMs)) {
    // A small lead beyond skew can clear on one fresh read; a large future quote cannot.
    const ahead = Math.max(asOf - now, tickAt - now, tickAt - asOf);
    return reject("Thời gian báo giá cuối không khớp với thời gian phân tích hoặc đồng hồ máy.", ahead <= 1000);
  }
  for (const tf of frames) {
    const closed = Date.parse(timeframes[tf].quality.last_closed_close_utc);
    const previous = Date.parse(initial.regime[tf].as_of_utc);
    if (!(closed <= asOf && now - closed <= (frameSeconds[tf] + 180) * 1000))
      return reject(`Thời gian nến ${tf} không hợp lệ khi xác nhận giá.`);
    if (tf === "M15" ? closed < previous : closed !== previous)
      return reject(`Nến ${tf} không còn khớp với lượt phân tích.`);
  }
  if (!(now <= expiresAt)) return reject("Tick cuối đã quá 30 giây.", true);
  // Clamp the tolerated lead so downstream expiry checks compare against machine time.
  return { ok: true, asOf: Math.min(asOf, now), expiresAt };
}

export function quoteWindow(raw: unknown, initial: MarketContext, now: number) {
  const checked = checkFinalQuote(raw, initial, now);
  return checked.ok ? { asOf: checked.asOf, expiresAt: checked.expiresAt } : null;
}

const unavailableContext = z.strictObject({
  schema_version: z.literal(1), status: z.literal("UNAVAILABLE"), reason: z.string(),
});
const holdMessages = new Map([
  ["TICK_INVALID", "Báo giá không hợp lệ hoặc đã cũ."],
  ["SPECS_INVALID", "Thông số giao dịch của mã không hợp lệ."],
  ["SPREAD_MISSING", "Thiếu dữ liệu spread."],
  ["SPREAD_LIMIT", "Spread vượt giới hạn."],
  ["HOLD", "Bridge chặn dữ liệu thị trường."],
  ["STALE", "Dữ liệu thị trường đã hết hạn hoặc sai thời gian."],
  ["INVALID_DATA", "Bridge không xác thực được dữ liệu (INVALID_DATA)."],
  ["FUTURE_TICK", "Thời gian tick đi trước ảnh chụp hoặc đồng hồ máy. Kiểm tra giờ UTC (FUTURE_TICK)."],
  ["STALE_TICK", "Tick đã quá 30 giây khi xác thực (STALE_TICK)."],
  ["INVALID_TICK_TIME", "Thời gian tick không hợp lệ (INVALID_TICK_TIME)."],
  ["STALE_OR_FUTURE_SNAPSHOT", "Ảnh chụp thị trường quá hạn hoặc đi trước đồng hồ máy (STALE_OR_FUTURE_SNAPSHOT)."],
  ["INVALID_SPREAD", "Spread không khớp giá mua/bán (INVALID_SPREAD)."],
  ["INVALID_SPECS", "Thông số mã không hợp lệ (INVALID_SPECS)."],
  ["UPSTREAM_QUALITY", "Dữ liệu nến không qua kiểm tra chất lượng (UPSTREAM_QUALITY)."],
  ["INVALID_TIME", "Mốc thời gian không hợp lệ (INVALID_TIME)."],
  ["INVALID_NUMBER", "Giá trị số không hợp lệ (INVALID_NUMBER)."],
  ["INVALID_COLUMNS", "Cấu trúc cột nến không hợp lệ (INVALID_COLUMNS)."],
  ["INVALID_ROW_COUNT", "Số nến không khớp (INVALID_ROW_COUNT)."],
  ["INVALID_ROW", "Cấu trúc dòng nến không hợp lệ (INVALID_ROW)."],
  ["UNALIGNED_OR_FORMING", "Nến lệch khung giờ hoặc chưa đóng (UNALIGNED_OR_FORMING)."],
  ["UNORDERED_OR_OVERLAPPING", "Nến sai thứ tự hoặc chồng lấn (UNORDERED_OR_OVERLAPPING)."],
  ["INVALID_OHLC", "Giá mở, cao, thấp, đóng không nhất quán (INVALID_OHLC)."],
  ["INVALID_TICK_VOLUME", "Khối lượng tick không hợp lệ (INVALID_TICK_VOLUME)."],
  ["STALE_BARS", "Nến quá hạn khi xác thực (STALE_BARS)."],
  ["MISMATCHED_CANDLE_TIME", "Giờ nến không khớp báo cáo chất lượng (MISMATCHED_CANDLE_TIME)."],
  ["MALFORMED_SNAPSHOT", "Ảnh chụp thị trường sai cấu trúc (MALFORMED_SNAPSHOT)."],
  ["INVALID_SYMBOL", "Mã thị trường không hợp lệ (INVALID_SYMBOL)."],
  ["INVALID_SOURCE", "Nguồn dữ liệu không hợp lệ (INVALID_SOURCE)."],
  ["CONTEXT_PROJECTION_FAILED", "Lỗi tổng hợp dữ liệu M15 (CONTEXT_PROJECTION_FAILED)."],
  ["MALFORMED", "Dữ liệu tổng hợp không hợp lệ."],
  ["OVERSIZE", "Dữ liệu tổng hợp vượt giới hạn kích thước."],
]);
for (const tf of frames) {
  holdMessages.set(`${tf}_STALE`, `Nến ${tf} đã quá hạn.`);
  holdMessages.set(`${tf}_INVALID`, `Dữ liệu nến ${tf} không hợp lệ.`);
}

/** Return only validated context or a local diagnostic, never raw bridge text. */
export function checkContext(raw: unknown, symbol: string, now: number): MarketContext | string {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const hold = unavailableContext.safeParse(raw);
    if (hold.success) {
      const gap = /^DATA_GAP:(H4|H1|M15):missing=(\d+)(?::(.+)\.\.(.+))?$/.exec(hold.data.reason);
      if (gap) {
        const interval = gap[3] && gap[4] ? ` ${gap[3]}..${gap[4]}` : "";
        return `Thiếu ${gap[2]} nến ${gap[1]} (DATA_GAP)${interval}. MT5 chưa cung cấp đủ lịch sử đóng.`;
      }
    }
    return (hold.success && holdMessages.get(hold.data.reason)) || "Phản hồi dữ liệu thị trường không hợp lệ.";
  }
  const c = parsed.data;
  const asOf = Date.parse(c.as_of_utc);
  const expires = Date.parse(c.expires_utc);
  if (c.symbol !== symbol) return "Dữ liệu không đúng mã yêu cầu.";
  if (!Number.isFinite(now) || !Number.isFinite(asOf) || !Number.isFinite(expires))
    return "Mốc thời gian dữ liệu không hợp lệ (INVALID_TIME).";
  if (expires < asOf || expires > asOf + quoteLifetimeMs)
    return `Thời hạn dữ liệu không hợp lệ: ${expires - asOf} ms (INVALID_CONTEXT_TTL).`;
  if (now > expires) return "Dữ liệu thị trường đã hết hạn.";
  if (asOf > now) return `Thời gian ghi nhận dữ liệu đi trước đồng hồ máy ${asOf - now} ms (FUTURE_AS_OF).`;
  for (const tf of frames) {
    const closed = Date.parse(c.regime[tf].as_of_utc);
    if (!(closed <= asOf)) return `Thời gian đóng nến ${tf} không hợp lệ.`;
    if (!(now - closed <= (frameSeconds[tf] + 180) * 1000)) return `Nến ${tf} đã quá hạn.`;
  }
  if ((c.m15_profile.status === "OK") !== (c.m15_tick_vwap !== null)) return "Dữ liệu VWAP M15 không nhất quán.";
  if (c.watchlist.length && (blockingGaps(c).M15 || c.m15_profile.status !== "OK")) return "Thiếu dữ liệu M15 cho danh sách theo dõi.";
  if (
    c.watchlist.some(
      (w) =>
        w.as_of_utc !== c.regime.M15.as_of_utc ||
        !(w.side === "LONG"
          ? w.stop < w.invalidation && w.invalidation < w.trigger
          : w.stop > w.invalidation && w.invalidation > w.trigger),
    )
  )
    return "Mức giá hoặc thời gian trong danh sách theo dõi M15 không hợp lệ.";
  return c;
}

export function validContext(raw: unknown, symbol: string, now: number): MarketContext | null {
  const checked = checkContext(raw, symbol, now);
  return typeof checked === "string" ? null : checked;
}

/** Translate the Risk Engine's failed entry-distance check without forwarding raw tool text. */
export function entryDistanceReason(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("checks" in result) || !Array.isArray(result.checks))
    return undefined;
  for (const check of result.checks) {
    if (check?.check !== "entry_near_market" || check.passed !== false) continue;
    const detail = typeof check.detail === "string" && check.detail.length <= 160 ? check.detail : "";
    const match = /^entry (\d+(?:\.\d+)?) points from executable price [^\r\n]+ \(limit (\d+(?:\.\d+)?(?:e[+-]?\d+)?)\)$/i.exec(detail);
    if (match) {
      const distance = Number(match[1]);
      const limit = Number(match[2]);
      if (Number.isFinite(distance) && Number.isFinite(limit)) {
        const format = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 6 });
        return `Điểm vào quá xa giá có thể khớp: cách ${format.format(distance)} điểm, tối đa ${format.format(limit)} điểm.`;
      }
    }
    return "Điểm vào quá xa giá có thể khớp.";
  }
  return undefined;
}

// Diagnostic vocabulary only. Never copy account values, unrecognized bridge text or errors into the trace.
const failureLabels = new Map(Object.entries({
  side: "Hướng mua/bán không hợp lệ", prices: "Giá vào hoặc SL không hợp lệ", stop_side: "SL sai phía",
  symbol_specs: "Thông số mã không hợp lệ", account_currency: "Chưa xác định tiền tệ tài khoản",
  costs_configured: "Chưa xác nhận chi phí", tick_fresh: "Báo giá cũ hoặc không hợp lệ",
  spread: "Spread vượt giới hạn hoặc thiếu dữ liệu", entry_near_market: "Entry quá xa giá khớp",
  stops_level: "SL gần hơn mức tối thiểu của broker", loss_calculation: "Không tính được khoản lỗ",
  existing_positions_risk: "Không xác định được rủi ro vị thế hiện có", risk_capital: "Vốn tính rủi ro không hợp lệ",
  sizing: "Khối lượng không đạt giới hạn rủi ro", margin: "Ký quỹ thiếu hoặc không xác minh được",
  portfolio_exposure: "Mã đã có vị thế hoặc danh mục không hợp lệ",
}));
const sizingLabels = new Map([
  ["An existing position has unknown or invalid stop-loss risk.", "Không xác định được rủi ro SL của vị thế hiện có"],
  ["One-position limit: account already has an open position.", "Đã có vị thế, giới hạn một vị thế"],
  ["The portfolio total-risk limit has been reached.", "Đã chạm giới hạn tổng rủi ro"],
  ["Broker minimum volume exceeds the available risk budget.", "Khối lượng tối thiểu vượt ngân sách rủi ro"],
]);
export function riskFailures(result: unknown): string[] {
  const checks = (result as {checks?: unknown} | null)?.checks;
  if (!Array.isArray(checks)) return [];
  return checks.slice(0, 32).flatMap(c => {
    if (c?.passed !== false || !failureLabels.has(c.check)) return [];
    let label = failureLabels.get(c.check)!;
    const detail = typeof c.detail === "string" && c.detail.length <= 160 ? c.detail : "";
    if (c.check === "entry_near_market") label = entryDistanceReason({checks:[c]}) ?? label;
    if (c.check === "sizing") label = sizingLabels.get(detail) ?? label;
    const spread = /^spread ([\d.]+) points \(limit ([\d.]+)\)$/.exec(detail);
    const stop = /^stop distance ([\d.]+) points \(broker minimum ([\d.]+)\)$/.exec(detail);
    if (c.check === "spread" && spread) label = `Spread ${spread[1]} điểm, tối đa ${spread[2]} điểm`;
    if (c.check === "stops_level" && stop) label = `SL cách ${stop[1]} điểm, tối thiểu ${stop[2]} điểm`;
    return [`${label} (${c.check})`];
  });
}
export type RiskObservation = { status: "APPROVED" | "REJECTED" | "UNVERIFIED" | "UNAVAILABLE" | "NOT_CHECKED"; reasons: string[] };
export function sizingObservation(raw: unknown, approved: boolean, problem?: string): RiskObservation {
  const r = raw as {decision?:unknown; approved?:unknown} | null;
  if (approved) return {status:"APPROVED", reasons:[]};
  const rejected = r?.decision === "HOLD" && r.approved === false;
  const reasons = riskFailures(raw);
  // An approved receipt can still fail Desk-side verification (e.g. bridge clock
  // lead) with every Risk Engine check passed, so reasons must never be empty.
  if (problem && sizingProblems[problem as keyof typeof sizingProblems])
    reasons.unshift(`${sizingProblems[problem as keyof typeof sizingProblems]} (${problem})`);
  if (!reasons.length) reasons.push(rejected
    ? "Risk Engine từ chối nhưng không trả check thất bại cụ thể (SIZING_REJECTED)"
    : "Risk Engine không trả kết quả duyệt xác minh được (SIZING_UNVERIFIED)");
  return {status:rejected ? "REJECTED" : "UNVERIFIED", reasons};
}

export function freshTick(value: unknown, now: number) {
  const parsed = time.safeParse(value);
  if (!parsed.success) return false;
  const age = now - Date.parse(parsed.data);
  return age >= 0 && age <= quoteLifetimeMs;
}

const sizing = z.object({
  symbol: z.string(), side: z.enum(["buy", "sell"]), entry_price: price, stop_loss_price: price,
  decision: z.literal("RISK_APPROVED"), approved: z.literal(true), volume: price,
  tick: z.object({ fresh: z.literal(true), time_utc: time, age_seconds: z.number().min(0).max(30) }),
  as_of_utc: time, checks: z.array(z.object({ passed: z.literal(true) })).min(1),
  reasons: z.array(z.string()).max(0),
});

/** Validate the bridge echo, not just the caller's request or an AI's claim. */
export function sizingProblem(raw: unknown, args: Record<string, unknown>, now: number): keyof typeof sizingProblems | undefined {
  const parsed = sizing.safeParse(raw);
  if (!parsed.success) return "INVALID_SIZING";
  const r = parsed.data;
  if (r.symbol !== args.symbol || r.side !== args.side || r.entry_price !== args.entry_price ||
      r.stop_loss_price !== args.stop_loss_price) return "SIZING_MISMATCH";
  const tick = Date.parse(r.tick.time_utc), stamp = Date.parse(r.as_of_utc);
  if (!Number.isFinite(now) || !Number.isFinite(tick) || !Number.isFinite(stamp)) return "INVALID_TIME";
  // Same 100 ms bridge-clock envelope as the final-quote gate: the bridge stamps
  // as_of_utc with its own clock, which can lead Node by a few ms and otherwise
  // turns an approved sizing into an unexplained UNVERIFIED. Staleness is unchanged.
  if (tick > now + clockSkewMs) return "FUTURE_TICK";
  if (now - tick > quoteLifetimeMs) return "STALE_TICK";
  if (tick > stamp + clockSkewMs) return "TICK_AFTER_SNAPSHOT";
  if (stamp > now + clockSkewMs) return "FUTURE_AS_OF";
  return undefined;
}
/** Clock lead beyond the skew envelope that one fresh sizing read can clear. */
export function sizingClockLeadMs(raw: unknown, args: Record<string, unknown>, now: number): number {
  const problem = sizingProblem(raw, args, now);
  if (problem !== "FUTURE_TICK" && problem !== "FUTURE_AS_OF" && problem !== "TICK_AFTER_SNAPSHOT") return 0;
  const r = raw as {tick?: {time_utc?: unknown}; as_of_utc?: unknown} | null;
  const tick = Date.parse(String(r?.tick?.time_utc)), stamp = Date.parse(String(r?.as_of_utc));
  const lead = Math.max(tick - now, stamp - now, tick - stamp);
  return Number.isFinite(lead) && lead > clockSkewMs && lead <= 1000 ? lead : 0;
}
export function approvedSizing(raw: unknown, args: Record<string, unknown>, now: number) {
  return sizingProblem(raw, args, now) === undefined;
}
const sizingProblems = {
  INVALID_SIZING: "Thiếu hoặc sai dữ liệu xác nhận khối lượng",
  SIZING_MISMATCH: "Mã, hướng, giá vào hoặc SL không khớp yêu cầu",
  INVALID_TIME: "Mốc thời gian không hợp lệ",
  FUTURE_TICK: "Báo giá đi trước đồng hồ máy",
  STALE_TICK: "Báo giá đã quá 30 giây",
  TICK_AFTER_SNAPSHOT: "Báo giá mới hơn kết quả tính khối lượng",
  FUTURE_AS_OF: "Thời gian ghi nhận kết quả đi trước đồng hồ máy",
};

const contextClockStepMs = 16;
const tickEnvelopeLimitMs = 100;
const timedQuote = z.object({ time_utc: time, as_of_utc: time.optional(), fresh: z.boolean(), bid: price, ask: price });

/** Scope to one engine turn. Coalesce only compact reads, never quotes or risk checks. */
export function contextSession(client: Mt5Caller, symbol: string, now = Date.now, onHold?: () => void, verifiedAnalysisClock = false) {
  // The first failure invalidates this entire turn, including parallel readers. Only a
  // new session may recover; never clear the latch or reuse an earlier approval.
  let retryable = false;
  function hold(reason: string, transient = false) {
    if (issue === "DATA_HOLD") return;
    issue = "DATA_HOLD";
    dataReason = reason;
    retryable = transient;
    cached = null;
    onHold?.();
  }
  function quoteHold(raw: unknown, source: string, snapshot?: Record<string, unknown>, waitedForTick = false) {
    const snapshotAt = snapshot?.as_of_utc;
    const quote = timedQuote.safeParse(raw);
    // Diagnose a refusal only. Never return broker text, override a gate or grant another AI run.
    if (!quote.success) return hold(`${source}: thiếu hoặc sai giá hay thời gian tick (INVALID_TICK).`);
    if (quote.data.ask < quote.data.bid) return hold(`${source}: giá Ask thấp hơn Bid (INVALID_SPREAD).`);
    // IPC latency can hide a small negative age. Use the bridge's original observation.
    const observed = time.safeParse(quote.data.as_of_utc ?? snapshotAt);
    const tickAt = Date.parse(quote.data.time_utc);
    const current = now();
    const age = Math.min(current, observed.success ? Date.parse(observed.data) : Infinity) - tickAt;
    if (age < 0) return hold(`${source}: thời gian báo giá đi trước đồng hồ máy ${-age} ms (FUTURE_TICK).`, age >= -100);
    if (age > quoteLifetimeMs || current - tickAt > quoteLifetimeMs) return hold(`${source}: báo giá đã quá 30 giây.`, true);
    const tick = raw as Record<string, unknown>;
    if (!quote.data.fresh) {
      if (Array.isArray(tick.problems) && tick.problems.includes("inconsistent tick timestamps"))
        return hold(`${source}: hai mốc thời gian tick không khớp (TICK_MISMATCH).`);
      if (typeof tick.age_seconds === "number" && tick.age_seconds < 0)
        return hold(`${source}: tick đi trước lúc đọc tại bridge (FUTURE_TICK).`);
      return hold(`${source}: bridge từ chối báo giá (TICK_INVALID).`);
    }
    const stamp = time.safeParse(snapshot ? snapshotAt : quote.data.as_of_utc);
    if (!stamp.success) return hold(`${source}: thiếu hoặc sai mốc thời gian (INVALID_TIME).`);
    const at = Date.parse(stamp.data);
    if (at > current) return hold(`${source}: thời gian ghi nhận đi trước máy ${at - current} ms (FUTURE_AS_OF).`,
      waitedForTick && at - current <= tickEnvelopeLimitMs);
    if (tickAt > at) return hold(`${source}: tick mới hơn ảnh chụp (TICK_AFTER_SNAPSHOT).`);
    if (!snapshot) return hold(`${source}: thời gian ghi nhận không hợp lệ (INVALID_TIME).`);
    const limits = snapshot.limits_points as Record<string, unknown> | undefined;
    if (typeof tick.spread_points === "number" && typeof limits?.max_spread === "number" &&
        tick.spread_points > limits.max_spread) return hold(`${source}: spread vượt giới hạn (SPREAD_LIMIT).`);
    const specs = snapshot.specs as Record<string, unknown> | undefined;
    if (specs?.eligible_for_trade_analysis === false) return hold(`${source}: thông số mã không hợp lệ (SPECS_INVALID).`);
    const series = snapshot.timeframes as Record<string, { quality?: { stale?: boolean } }> | undefined;
    for (const tf of frames) {
      if (series?.[tf]?.quality?.stale === true) return hold(`${source}: nến ${tf} đã quá hạn (${tf}_STALE).`);
      if (!closedFrame.safeParse(series?.[tf]).success) return hold(`${source}: nến ${tf} thiếu hoặc không hợp lệ (${tf}_INVALID).`);
    }
    hold(`${source}: bridge không cho phép phân tích (UPSTREAM_HOLD).`);
  }
  // Refreshes can change the quote and advance M15, never the setup's H4/H1 bars.
  let initial: MarketContext | undefined;
  function matchesFrame(tf: "H4" | "H1", closed: string) {
    return initial !== undefined && Date.parse(closed) === Date.parse(initial.regime[tf].as_of_utc);
  }
  function frameHold() {
    hold("Nến H4/H1 không khớp dữ liệu đầu lượt. Cần phân tích lại.", true);
    return { analysis_allowed: false, hold_reasons: [dataReason] };
  }
  let cached: MarketContext | null = null;
  let pending: Promise<unknown> | undefined;
  let dataReason: string | undefined;
  let issue: "DATA_HOLD" | "BLOCKED" | undefined;
  // An exploratory rejection cannot approve or veto a different, independently checked setup.
  const rejected = new Map<string, string | undefined>();
  let lastRejectedReason: string | undefined;
  const approved = new Map<string, string>();
  const refusedIds = new Set<string>();
  // Scoped to this symbol and cycle; show local run ordinals rather than internal IDs.
  const runs = new Map<string, number>();
  const attempts: (RiskObservation & {run: number | null; proposal: string | null; side: string; entry: number; stop: number})[] = [];
  function record(args: Record<string, unknown>, run: string | undefined, proposal: string | undefined, observation: RiskObservation) {
    if (args.symbol !== symbol || !key(args.side, args.entry_price, args.stop_loss_price)) return;
    if (run && !runs.has(run)) runs.set(run, runs.size + 1);
    attempts.push({ ...observation, run: run ? runs.get(run)! : null,
      proposal: proposal && /^[A-Za-z0-9_-]{1,64}$/.test(proposal) ? proposal : null,
      side: String(args.side), entry: Number(args.entry_price), stop: Number(args.stop_loss_price) });
  }
  function diagnostics(ai: AiDecision | null, challenger?: {run:string}) {
    return attempts.map(a => ({...a, matches: !!(a.run && challenger && a.run === runs.get(challenger.run) &&
      ai && ai.decision !== 'HOLD' && ai.symbol === symbol && ai.proposal_id === a.proposal &&
      ai.decision.toLowerCase() === a.side && ai.entry === a.entry && ai.stop_loss === a.stop)}));
  }
  function key(side: unknown, entry: unknown, stop: unknown) {
    if (side !== "buy" && side !== "sell") return null;
    if (![entry, stop].every(v => typeof v === "number" && Number.isFinite(v) && v > 0)) return null;
    return JSON.stringify([side, entry, stop]);
  }
  const dataHeld = () => issue === "DATA_HOLD";
  async function readContext(signal?: AbortSignal): Promise<unknown> {
    const raw = await client.callTool("mt5_get_market_context", { symbol }, signal);
    if (!verifiedAnalysisClock || signal?.aborted || dataHeld()) return raw;
    // Share one wait across parallel readers. Only the compact analysis timestamp
    // may lead by a clock step; never extend expiry or adjust the clock passed to validation.
    const received = now();
    const parsed = schema.safeParse(raw);
    if (!parsed.success || parsed.data.symbol !== symbol) return raw;
    const stamp = Date.parse(parsed.data.as_of_utc);
    const expires = Date.parse(parsed.data.expires_utc);
    if (stamp > received && stamp - received <= contextClockStepMs &&
        expires >= stamp && expires <= received + quoteLifetimeMs) {
      await delay(contextClockStepMs, undefined, { signal });
    }
    return raw;
  }
  // Check again after awaiting a shared refresh: another tool may have invalidated this turn.
  async function load(signal?: AbortSignal): Promise<MarketContext | null> {
    if (issue === "DATA_HOLD" || signal?.aborted) return null;
    if (cached && validContext(cached, symbol, now())) return structuredClone(cached);
    cached = null;
    try {
      pending ??= readContext(signal).finally(() => {
        pending = undefined;
      });
      const raw = await pending;
      const checked = checkContext(raw, symbol, now());
      if (typeof checked === "string") {
        const refusal = unavailableContext.safeParse(raw);
        hold(checked, refusal.success && ["TICK_INVALID", "STALE_TICK", "FUTURE_TICK", "STALE"].includes(refusal.data.reason));
      } else if (initial && (!matchesFrame("H4", checked.regime.H4.as_of_utc) || !matchesFrame("H1", checked.regime.H1.as_of_utc))) {
        frameHold();
      } else if (!signal?.aborted && !dataHeld()) {
        initial ??= checked;
        cached = checked;
        return structuredClone(cached);
      }
    } catch {
      hold("Không đọc được dữ liệu thị trường từ bridge.", !signal?.aborted);
    }
    hold("Lượt đọc dữ liệu đã bị hủy.");
    return null;
  }
  const tools: Mt5Caller = {
    async callTool(name, args, signal, run, proposalId) {
      if (name === "mt5_get_market_context") {
        if (args.symbol !== symbol) hold("Dữ liệu không đúng mã yêu cầu.");
        return (await load(signal)) ?? { status: "UNAVAILABLE", reason: "DATA_HOLD" };
      }
      // Never send a sizing request after this session lost its data gate.
      if (name === "mt5_calculate_position_size" && (issue === "DATA_HOLD" || signal?.aborted))
        return { decision: "HOLD", approved: false, volume: null, reasons: ["DATA_HOLD"] };
      try {
        const result = await client.callTool(name, args, signal);
        const data = result as Record<string, unknown> | null;
        if (name === "mt5_get_market_snapshot") {
          const parsed = finalSnapshot.safeParse(result);
          if (parsed.success && (!matchesFrame("H4", parsed.data.timeframes.H4.quality.last_closed_close_utc) ||
              !matchesFrame("H1", parsed.data.timeframes.H1.quality.last_closed_close_utc))) return frameHold();
          if (!parsed.success || parsed.data.symbol !== symbol || !freshTick(parsed.data.tick.time_utc, now()) ||
              !(Date.parse(parsed.data.tick.time_utc) <= Date.parse(parsed.data.as_of_utc) &&
                Date.parse(parsed.data.as_of_utc) <= now())) {
            if (data?.symbol !== symbol) hold("Ảnh chụp thiếu hoặc sai mã thị trường.");
            else quoteHold(data.tick, "Ảnh chụp thị trường", data);
          }
        }
        if (name === "mt5_get_closed_candles" && (args.timeframe === "H1" || args.timeframe === "H4")) {
          const parsed = closedFrame.safeParse(result);
          if (!parsed.success || data?.symbol !== symbol || data.timeframe !== args.timeframe ||
              !matchesFrame(args.timeframe, parsed.data.quality.last_closed_close_utc)) return frameHold();
        }
        if (name === "mt5_get_tick") {
          if (data?.symbol !== symbol) hold("Tick thiếu hoặc sai mã thị trường.");
          else {
            // Wait only for the bridge timestamp, never for a future or stale price.
            const received = now();
            const tickValid = data.fresh === true && freshTick(data.time_utc, received);
            let waited = false;
            if (verifiedAnalysisClock && tickValid && args.symbol === symbol && !dataHeld() &&
                !freshTick(data.as_of_utc, received)) {
              const quote = timedQuote.safeParse(data);
              if (quote.success && quote.data.as_of_utc && quote.data.bid <= quote.data.ask) {
                const target = Date.parse(quote.data.as_of_utc);
                let ahead = target - received;
                const deadline = performance.now() + tickEnvelopeLimitMs;
                while (ahead > 0 && ahead <= tickEnvelopeLimitMs && !dataHeld()) {
                  const remaining = Math.ceil(deadline - performance.now());
                  if (remaining <= 0) break;
                  waited = true;
                  await delay(Math.min(remaining, Math.max(4, ahead)), undefined, {signal});
                  signal?.throwIfAborted();
                  ahead = target - now();
                }
              }
            }
            const checked = waited ? now() : received;
            if (!tickValid || !freshTick(data.time_utc, checked) || !freshTick(data.as_of_utc, checked) ||
                Date.parse(String(data.time_utc)) > Date.parse(String(data.as_of_utc)))
              quoteHold(data, "Tick", undefined, waited);
          }
        }
        if (name === "mt5_calculate_position_size") {
          const id = key(args.side, args.entry_price, args.stop_loss_price);
          const proof = JSON.stringify([run, proposalId]);
          const unverified = { decision: "HOLD", approved: false, volume: null, reasons: ["UNVERIFIED"] };
          if (!id || args.symbol !== symbol || signal?.aborted || dataHeld()) {
            issue ??= "BLOCKED";
            return unverified;
          } else if (data?.decision === "HOLD" && data.approved === false) {
            lastRejectedReason = entryDistanceReason(data);
            rejected.set(id, lastRejectedReason);
            if (proposalId) refusedIds.add(proposalId);
            record(args, run, proposalId, sizingObservation(result, false));
          } else {
            const received = now();
            let problem = sizingProblem(result, args, received);
            // Analysis only: an otherwise valid receipt can lead Node by one Windows clock tick.
            // Never wait out a future quote, change a timestamp, or retry a risk calculation.
            if (verifiedAnalysisClock && problem === "FUTURE_AS_OF") {
              const ahead = Date.parse(String(data?.as_of_utc)) - received;
              if (ahead > 0 && ahead <= 16) {
                await delay(16, undefined, { signal });
                signal?.throwIfAborted();
                if (dataHeld()) return unverified;
                problem = sizingProblem(result, args, now());
              }
            }
            if (problem) {
              issue ??= "BLOCKED";
              record(args, run, proposalId, {status: "UNVERIFIED", reasons: [
                `${sizingProblems[problem]} (${problem})`, ...riskFailures(result),
              ]});
              // Do not show the model an approval that the Desk itself cannot verify.
              return unverified;
            }
            if (run && proposalId) {
              if (approved.has(proof) && approved.get(proof) !== id) refusedIds.add(proposalId);
              approved.set(proof, id);
            }
            record(args, run, proposalId, sizingObservation(result, true));
          }
        }
        return result;
      } catch (error) {
        const sizing = name === "mt5_calculate_position_size";
        if (sizing) record(args, run, proposalId, {status:"UNAVAILABLE", reasons:[]});
        hold(sizing ? "Không xác minh được khối lượng." : "Không đọc được công cụ dữ liệu thị trường.",
          !sizing && !signal?.aborted);
        throw error;
      }
    },
  };
  function verdict(proposal?: AiDecision | null, challenger?: { run: string; report: string }) {
    if (issue) return issue;
    if (!proposal || proposal.decision === "HOLD" || proposal.status !== "READY_TO_EXECUTE")
      return rejected.size ? "BLOCKED" as const : undefined;
    const id = key(proposal.decision.toLowerCase(), proposal.entry, proposal.stop_loss);
    if (!id || proposal.symbol !== symbol || rejected.has(id) || refusedIds.has(proposal.proposal_id) ||
        !challenger || !challengerApproves(challenger.report, proposal.proposal_id) ||
        approved.get(JSON.stringify([challenger.run, proposal.proposal_id])) !== id) return "BLOCKED" as const;
    return undefined;
  }
  function rejectionReason(proposal: AiDecision | null): string | undefined {
    if (issue) return undefined;
    const id = key(proposal?.decision.toLowerCase(), proposal?.entry, proposal?.stop_loss);
    if (id) return rejected.get(id);
    return proposal?.decision === "HOLD" && lastRejectedReason
      ? `Phương án thử gần nhất bị từ chối. ${lastRejectedReason}`
      : undefined;
  }
  return { load, tools, issue: verdict, rejectionReason, diagnostics, dataReason: () => dataReason, retryable: () => retryable };
}
