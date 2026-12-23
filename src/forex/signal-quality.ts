import { z } from "zod";
import { breakoutState } from "./breakout.js";
import type { Proposal } from "./entry-contract.js";
import { approvedSizing, blockingGaps, type MarketContext } from "./market-context.js";

const costs = z.object({
  loss_per_lot: z.number().positive(), stressed_stop_price: z.number().positive(),
  buffer_points: z.number().nonnegative(), stop_distance_points: z.number().positive(),
  config: z.object({ costs_per_lot: z.number().nonnegative(), costs_currency: z.string().trim().min(1) }),
  account_currency: z.string().trim().min(1),
});

/** Linear price-to-money estimate using the engine's stressed loss as the calibration.
 * Charge the buffer once on each alternative outcome, not twice on the stop. Excludes swap. */
export function estimatedNetR(plan: Proposal, risk: unknown, now: number): number | null {
  if (!plan.take_profit.length || !approvedSizing(risk, {
    symbol: plan.symbol, side: plan.decision.toLowerCase(), entry_price: plan.entry, stop_loss_price: plan.stop_loss,
  }, now)) return null;
  const parsed = costs.safeParse(risk);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (r.account_currency.toUpperCase() !== r.config.costs_currency) return null;
  const sign = plan.decision === "BUY" ? 1 : -1;
  const distance = sign * (plan.entry - plan.stop_loss);
  const buffer = sign * (plan.stop_loss - r.stressed_stop_price);
  const expected = distance * (r.buffer_points / r.stop_distance_points);
  if (!(distance > 0 && buffer >= 0) || !Number.isFinite(expected) ||
      Math.abs(buffer - expected) > 16 * Number.EPSILON * Math.max(plan.entry, r.stressed_stop_price)) return null;
  let nearest = Infinity;
  for (const tp of plan.take_profit) {
    const gain = sign * (tp - plan.entry);
    if (!(gain > 0 && Number.isFinite(gain))) return null;
    nearest = Math.min(nearest, gain);
  }
  const reward = (nearest - buffer) / (distance + buffer) * r.loss_per_lot;
  const fee = r.config.costs_per_lot;
  const loss = r.loss_per_lot + fee;
  const ratio = (reward - fee) / loss;
  return Number.isFinite(loss) && Number.isFinite(ratio) ? ratio : null;
}

const frames = z.object({ timeframes: z.object({ H1: z.unknown(), M15: z.unknown() }) });
const closeTime = z.object({ quality: z.object({ last_closed_close_utc: z.iso.datetime() }) });

/** Advisory only. Receives the checked final quote, never another read or an agent's estimate. */
export function signalQuality(initial: MarketContext, snapshot: unknown, plan: Proposal, risk: unknown, now: number) {
  const { H4, H1, M15 } = initial.regime;
  const final = frames.safeParse(snapshot).data?.timeframes;
  const closed = closeTime.safeParse(final?.M15).data?.quality.last_closed_close_utc;
  const rolled = closed !== undefined && Date.parse(closed) !== Date.parse(M15.as_of_utc);
  const regimes = { H4: H4.regime, H1: H1.regime, M15: rolled ? "UNAVAILABLE" as const : M15.regime };
  const breaks = { H1: breakoutState(final?.H1, "H1"), M15: breakoutState(final?.M15, "M15") };
  const trend = plan.decision === "BUY" ? "TRENDING_UP" : "TRENDING_DOWN";
  const opposite = plan.decision === "BUY" ? "TRENDING_DOWN" : "TRENDING_UP";
  const failed = plan.decision === "BUY" ? "FAILED_UP" : "FAILED_DOWN";
  const flags: string[] = [];
  for (const tf of ["H4", "H1", "M15"] as const) {
    if (blockingGaps(initial)[tf]) flags.push(`${tf} có khoảng trống dữ liệu`);
    const state = regimes[tf];
    if (state === opposite) flags.push(`${tf} ngược hướng đề xuất`);
    if (state === "UNCLEAR") flags.push(`${tf} chưa rõ xu hướng`);
    if (state === "VOLATILE") flags.push(`${tf} biến động mạnh`);
  }
  if (rolled) flags.push("M15 đã sang nến mới, không dùng lại xu hướng cũ");
  for (const tf of ["H1", "M15"] as const) {
    if (breaks[tf] === failed) flags.push(`${tf} phá vỡ giả theo hướng đề xuất`);
    if (breaks[tf] === "WHIPSAW") flags.push(`${tf} quét cả hai biên`);
    if (breaks[tf] === "UNAVAILABLE") flags.push(`${tf} thiếu chuỗi nến để kiểm tra phá vỡ`);
  }
  const netR = estimatedNetR(plan, risk, now);
  if (netR === null) flags.push("Thiếu dữ liệu để tính R/R ròng");
  else if (netR <= 0) flags.push("Mục tiêu gần nhất không bù chi phí");
  else if (netR < 1) flags.push("Lợi nhuận ròng ước tính thấp hơn rủi ro");
  return {
    regimes, breaks, netR, flags, asOf: { H4: H4.as_of_utc, H1: H1.as_of_utc, M15: closed ?? M15.as_of_utc },
    trendAligned: Object.values(regimes).every(state => state === trend),
  };
}
