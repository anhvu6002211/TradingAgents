import { z } from "zod";

const utc = z.iso.datetime();
const price = z.number().positive();
// Historical spread can be null; the buffer comes from fresh sizing, never these rows.
const candle = z.tuple([utc, price, price, price, price, z.int().nonnegative(), z.int().nonnegative().nullable()]);
const series = z.object({
  quality: z.object({
    valid: z.literal(true), stale: z.literal(false), errors: z.array(z.unknown()).max(0).optional(),
    last_closed_close_utc: utc, last_closed_open_utc: utc.optional(), closed_count: z.int().optional(),
  }),
  columns: z.tuple([z.literal("time_utc"), z.literal("open"), z.literal("high"), z.literal("low"),
    z.literal("close"), z.literal("tick_volume"), z.literal("spread_points")]),
  rows: z.array(z.unknown()).min(22).max(2000),
});

/** Only called on a checked final snapshot. Neither signal bar defines the reference range. */
export function breakoutState(frame: unknown, tf: "H1" | "M15") {
  const parsed = series.safeParse(frame);
  if (!parsed.success) return "UNAVAILABLE";
  const { rows, quality } = parsed.data;
  if (quality.closed_count !== undefined && quality.closed_count !== rows.length) return "UNAVAILABLE";
  const period = tf === "H1" ? 3600000 : 900000;
  const end = Date.parse(quality.last_closed_close_utc);
  if (!(end > 0) || end % period || (quality.last_closed_open_utc !== undefined &&
      Date.parse(quality.last_closed_open_utc) !== end - period)) return "UNAVAILABLE";
  const window = z.array(candle).safeParse(rows.slice(-22));
  if (!window.success) return "UNAVAILABLE";
  let high = -Infinity, low = Infinity;
  for (const [i, [time, o, h, l, c]] of window.data.entries()) {
    if (Date.parse(time) !== end - (22 - i) * period || l > Math.min(o, c) || h < Math.max(o, c))
      return "UNAVAILABLE";
    if (i < 20) {
      high = Math.max(high, h);
      low = Math.min(low, l);
    }
  }
  if (!(high > low)) return "UNAVAILABLE";
  const priorClose = window.data[20]![4];
  const [, , h, l, close] = window.data[21]!;
  const above = priorClose > high || h > high;
  const below = priorClose < low || l < low;
  if (above && below) return "WHIPSAW";
  if (close > high) return "UP";
  if (close < low) return "DOWN";
  if (above) return "FAILED_UP";
  if (below) return "FAILED_DOWN";
  return "NONE";
}
