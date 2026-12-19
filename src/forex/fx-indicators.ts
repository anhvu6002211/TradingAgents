/**
 * Technical indicators computed from completed MT5 candles, so agents never estimate RSI, ATR or moving
 * averages by eye. Candles come from the read-only bridge (`mt5_get_closed_candles`); the maths is the
 * repository's TA-Lib-compatible `compute/indicators.ts`. Invalid or stale candles are refused, not used.
 */
import { z } from "zod";
import { type Bars, INDICATOR_NAMES, indicatorsOf } from "../compute/indicators.js";
import { defineTool, type Tool, ToolRefusalError } from "../tools/tool.js";
import type { Mt5Caller } from "./mt5-tools.js";

const SOURCE = "Computed from MetaTrader 5 completed candles (local read-only bridge)";
/** Candles the facts (change, slope, crossings) describe, counted back from the last closed one. */
const WINDOW = 20;

type IndicatorRequest = { name: (typeof INDICATOR_NAMES)[number]; periods?: number[] | undefined };

const DEFAULT_SET: IndicatorRequest[] = [
  { name: "ema", periods: [20, 50] },
  { name: "rsi", periods: [14] },
  { name: "atr", periods: [14] },
  { name: "macd", periods: [12, 26, 9] },
  { name: "adx", periods: [14] },
  { name: "bollinger", periods: [20] },
];

type Candle = { time_utc?: string; open: number; high: number; low: number; close: number };
type CandlesPayload = {
  symbol?: string;
  timeframe?: string;
  as_of_utc?: string;
  quality?: { valid?: boolean; stale?: boolean; errors?: string[]; last_closed_open_utc?: string | null };
  candles?: Candle[];
};

const round = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Number(value.toPrecision(8)) : null;

export function computeFxIndicators(payload: CandlesPayload, requests: IndicatorRequest[]) {
  const quality = payload.quality ?? {};
  const candles = payload.candles ?? [];
  if (quality.valid !== true || quality.stale === true) {
    const reasons = quality.errors?.length
      ? quality.errors.join("; ")
      : quality.stale
        ? "candles are stale"
        : "candles not valid";
    throw new ToolRefusalError(
      `MT5 candles not usable for indicators (${reasons}). Treat indicator evidence as unavailable: HOLD.`,
    );
  }
  if (candles.some((c) => typeof c.time_utc !== "string")) {
    throw new ToolRefusalError(
      "MT5 candles have no UTC timestamps (broker time offset unknown). Indicators unavailable: HOLD.",
    );
  }
  const bars: Bars = {
    dates: candles.map((c) => c.time_utc as string),
    highs: candles.map((c) => c.high),
    lows: candles.map((c) => c.low),
    closes: candles.map((c) => c.close),
  };
  const { results } = indicatorsOf(bars, requests, Math.max(0, candles.length - WINDOW));
  const indicators = results.map((result) => {
    if ("error" in result) return { label: result.label, error: result.error };
    return {
      label: result.label,
      lines: result.lines.map((line) => ({
        label: line.label,
        latest: line.latest ? { time_utc: line.latest.date, value: round(line.latest.value) } : null,
        ...(line.facts
          ? {
              [`change_last_${WINDOW}`]: round(line.facts.change),
              slope_per_candle: round(line.facts.slope),
              [`min_last_${WINDOW}`]: { time_utc: line.facts.min.date, value: round(line.facts.min.value) },
              [`max_last_${WINDOW}`]: { time_utc: line.facts.max.date, value: round(line.facts.max.value) },
            }
          : {}),
      })),
      crossings: result.crossings.map((c) => ({
        kind: c.kind,
        side_now: c.side,
        [`count_last_${WINDOW}`]: c.total,
        recent: c.events.slice(0, 3).map((e) => ({ time_utc: e.date, event: e.event })),
      })),
    };
  });
  return {
    symbol: payload.symbol,
    timeframe: payload.timeframe,
    source: SOURCE,
    as_of_utc: payload.as_of_utc,
    last_closed_candle_utc: quality.last_closed_open_utc ?? bars.dates.at(-1) ?? null,
    last_close: round(bars.closes.at(-1)),
    candles_used: candles.length,
    note: `Values are for completed candles only (the forming candle is excluded). Facts cover the last ${WINDOW} candles. ATR is in price units.`,
    indicators,
  };
}

export function createFxIndicatorTool(client: Mt5Caller): Tool {
  return defineTool({
    name: "fx_indicators",
    description:
      "Exact technical indicators from completed MT5 candles (H4, H1 or M15): EMA, SMA, RSI, ATR, MACD, ADX, Bollinger, Stochastic, ROC. Default set: EMA(20,50), RSI(14), ATR(14), MACD(12,26,9), ADX(14), Bollinger(20). Use this instead of estimating any indicator. Refuses stale or invalid candles (then indicator evidence is unavailable).",
    kind: "data",
    parallelSafe: true,
    input: z
      .object({
        symbol: z.string().min(3).max(32),
        timeframe: z.enum(["H4", "H1", "M15"]),
        indicators: z
          .array(
            z
              .object({
                name: z.enum(INDICATOR_NAMES),
                periods: z.array(z.number().int().min(1).max(500)).min(1).max(3).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(8)
          .optional()
          .describe("Leave out for the default set"),
        count: z.number().int().min(60).max(2000).default(300).describe("Completed candles to compute from"),
      })
      .strict(),
    output: z.unknown(),
    label: (input) => `${input.symbol} ${input.timeframe} indicators`,
    run: async (input, context) => {
      const payload = (await client.callTool(
        "mt5_get_closed_candles",
        { symbol: input.symbol, timeframe: input.timeframe, count: input.count },
        context.signal,
      )) as CandlesPayload;
      const result = computeFxIndicators(payload, input.indicators ?? DEFAULT_SET);
      return {
        payload: result,
        provenance: {
          source: SOURCE,
          subject: `${input.symbol} ${input.timeframe}`,
          ...(result.last_closed_candle_utc ? { as_of: result.last_closed_candle_utc } : {}),
          notes: ["Completed candles only; times are UTC."],
        },
        summary: `${input.symbol} ${input.timeframe}: ${result.indicators.length} indicators from ${result.candles_used} closed candles (last ${result.last_closed_candle_utc}).`,
      };
    },
  });
}
