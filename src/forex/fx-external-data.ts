/**
 * Free, key-less external evidence for the macro and sentiment agents.
 *
 * - fx_economic_calendar: ForexFactory's weekly calendar feed (scheduled releases with impact,
 *   forecast and previous; the feed has NO actual values and NO headlines).
 * - fx_cot_positioning: the CFTC Traders in Financial Futures report (futures only, latest week):
 *   institutional positioning in currency futures, as of Tuesday, published Friday.
 *
 * Both are read-only HTTP GETs that send nothing about the user. A failed fetch is an error the agent
 * must report as DATA UNAVAILABLE; nothing is ever synthesised.
 */
import { z } from "zod";
import { defineTool, type Tool, ToolRefusalError } from "../tools/tool.js";

const CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const CALENDAR_SOURCE = "ForexFactory weekly economic calendar (nfs.faireconomy.media)";
const COT_URL = "https://www.cftc.gov/dea/newcot/FinFutWk.txt";
const COT_SOURCE = "CFTC Commitments of Traders - Traders in Financial Futures, futures only (cftc.gov)";
const USER_AGENT = "Mozilla/5.0 (compatible; fx-research-desk/1.0)";
const FETCH_TIMEOUT_MS = 15_000;
/** The calendar feed rate-limits; it changes only when forecasts are revised. */
const CALENDAR_TTL_MS = 30 * 60_000;
/** COT changes once a week. */
const COT_TTL_MS = 6 * 60 * 60_000;
/** A cached copy older than this is not served even when a refresh fails. */
const STALE_LIMIT_MS = 24 * 60 * 60_000;

type Cached<T> = { at: number; value: T };
const cache = new Map<string, Cached<unknown>>();

async function fetchText(url: string, signal: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "*/*" },
    signal: AbortSignal.any([signal, timeout]),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.text();
}

/** Fresh copy when the TTL allows, else fetch; a failed fetch falls back to a copy under a day old. */
async function cached<T>(
  key: string | null,
  ttlMs: number,
  load: () => Promise<T>,
  now = Date.now(),
): Promise<{ value: T; fetchedAt: number; stale: boolean; error?: string }> {
  // Isolated transports must never share evidence or bypass their request ledger.
  if (key === null) return { value: await load(), fetchedAt: now, stale: false };
  const hit = cache.get(key) as Cached<T> | undefined;
  if (hit && now - hit.at < ttlMs) return { value: hit.value, fetchedAt: hit.at, stale: false };
  try {
    const value = await load();
    cache.set(key, { at: now, value });
    return { value, fetchedAt: now, stale: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (hit && now - hit.at < STALE_LIMIT_MS)
      return { value: hit.value, fetchedAt: hit.at, stale: true, error: message };
    throw new ToolRefusalError(`Source unavailable (${message}). Report this input as DATA UNAVAILABLE.`);
  }
}

/**
 * The two currency codes of a symbol, ignoring broker suffixes such as EURUSDm or GBPUSD.r.
 * Gold and bitcoin read the same way: XAUUSD -> XAU/USD, BTCUSD -> BTC/USD.
 */
export function currenciesOf(symbol: string): [string, string] {
  const match = /^([A-Z]{3})([A-Z]{3})/.exec(symbol.toUpperCase());
  if (!match) throw new ToolRefusalError(`Cannot read two currencies from symbol ${symbol}.`);
  return [match[1] as string, match[2] as string];
}

// Economic calendar -------------------------------------------------------------------------------

type CalendarRow = {
  title?: string;
  country?: string;
  date?: string;
  impact?: string;
  forecast?: string;
  previous?: string;
};
const IMPACT_RANK: Record<string, number> = { Low: 1, Medium: 2, High: 3 };

export function filterCalendar(
  rows: CalendarRow[],
  options: {
    currencies: string[];
    minImpact: "Low" | "Medium" | "High";
    fromMs: number;
    toMs: number;
    nowMs: number;
  },
) {
  const wanted = new Set(options.currencies);
  const min = IMPACT_RANK[options.minImpact] ?? 2;
  const events = [];
  for (const row of rows) {
    if (!row.country || !wanted.has(row.country) || !row.date) continue;
    const isHoliday = row.impact === "Holiday";
    if (!isHoliday && (IMPACT_RANK[row.impact ?? ""] ?? 0) < min) continue;
    const t = Date.parse(row.date);
    if (!Number.isFinite(t) || t < options.fromMs || t > options.toMs) continue;
    events.push({
      time_utc: new Date(t).toISOString(),
      currency: row.country,
      event: row.title ?? "",
      impact: row.impact ?? "",
      forecast: row.forecast || null,
      previous: row.previous || null,
      status: t <= options.nowMs ? "released (actual value NOT in this feed)" : "upcoming",
      hours_from_now: Math.round(((t - options.nowMs) / 3_600_000) * 10) / 10,
    });
  }
  return events.sort((a, b) => a.time_utc.localeCompare(b.time_utc));
}

export function createFxCalendarTool(read: typeof fetchText = fetchText): Tool {
  return defineTool({
    name: "fx_economic_calendar",
    description:
      "Scheduled economic releases and holidays for a symbol's two currencies, from ForexFactory's current-week calendar: UTC time, impact (Low/Medium/High), forecast and previous. Gold (XAU) and bitcoin (BTC) have no calendar of their own, so for XAUUSD/BTCUSD only USD releases are listed. It has NO actual values and NO news headlines; covers the current week (Sunday-Saturday, US Eastern) only. Use it for event risk around a setup.",
    kind: "data",
    parallelSafe: true,
    input: z
      .object({
        symbol: z
          .string()
          .min(3)
          .max(32)
          .describe("Symbol such as EURUSD, XAUUSD, BTCUSD or a broker variant like EURUSDm"),
        hours_back: z.number().int().min(0).max(168).default(24),
        hours_ahead: z.number().int().min(1).max(168).default(48),
        min_impact: z.enum(["Low", "Medium", "High"]).default("Medium"),
      })
      .strict(),
    output: z.unknown(),
    label: (input) => `${input.symbol} economic calendar`,
    run: async (input, context) => {
      const currencies = currenciesOf(input.symbol);
      const feed = await cached(read === fetchText ? "calendar" : null, CALENDAR_TTL_MS, async () => {
        const rows = JSON.parse(await read(CALENDAR_URL, context.signal)) as unknown;
        if (!Array.isArray(rows)) throw new Error("calendar feed is not a list");
        return rows as CalendarRow[];
      });
      const now = Date.now();
      const events = filterCalendar(feed.value, {
        currencies,
        minImpact: input.min_impact,
        fromMs: now - input.hours_back * 3_600_000,
        toMs: now + input.hours_ahead * 3_600_000,
        nowMs: now,
      });
      const fetched = new Date(feed.fetchedAt).toISOString();
      const highSoon = events.filter(
        (e) => e.impact === "High" && e.hours_from_now >= 0 && e.hours_from_now <= 4,
      );
      return {
        payload: {
          symbol: input.symbol,
          currencies,
          source: CALENDAR_SOURCE,
          fetched_at_utc: fetched,
          ...(feed.stale ? { warning: `Refresh failed (${feed.error}); this copy is from ${fetched}.` } : {}),
          window_utc: {
            from: new Date(now - input.hours_back * 3_600_000).toISOString(),
            to: new Date(now + input.hours_ahead * 3_600_000).toISOString(),
          },
          min_impact: input.min_impact,
          high_impact_within_4h: highSoon.length,
          events,
          limitations: [
            "No actual (released) values: whether a past release beat or missed forecast is unknown from this source.",
            "No news headlines, central-bank commentary or rate-expectation data.",
            "Current calendar week only; events after Saturday are not listed.",
          ],
        },
        provenance: {
          source: CALENDAR_SOURCE,
          subject: currencies.join("/"),
          as_of: fetched,
          notes: ["Times converted to UTC."],
        },
        summary: `${currencies.join("/")}: ${events.length} ${input.min_impact}+ events in window, ${highSoon.length} high-impact within 4h.`,
      };
    },
  });
}

// COT positioning ---------------------------------------------------------------------------------

/** CFTC contract market codes of the currency futures in the TFF report. */
const COT_CODES: Record<string, { code: string; market: string }> = {
  EUR: { code: "099741", market: "Euro FX (CME)" },
  GBP: { code: "096742", market: "British pound (CME)" },
  JPY: { code: "097741", market: "Japanese yen (CME)" },
  CHF: { code: "092741", market: "Swiss franc (CME)" },
  CAD: { code: "090741", market: "Canadian dollar (CME)" },
  AUD: { code: "232741", market: "Australian dollar (CME)" },
  NZD: { code: "112741", market: "New Zealand dollar (CME)" },
  MXN: { code: "095741", market: "Mexican peso (CME)" },
  USD: { code: "098662", market: "US Dollar Index (ICE)" },
  BTC: { code: "133741", market: "Bitcoin (CME)" },
};

/** Currencies whose futures are outside the TFF report, with the reason given to the agent. */
const COT_NOT_COVERED: Record<string, string> = {
  XAU: "Gold futures (COMEX) are published in the CFTC Disaggregated report, which this tool does not read.",
  XAG: "Silver futures (COMEX) are published in the CFTC Disaggregated report, which this tool does not read.",
};

/** Splits one CSV line, honouring double quotes (contract-unit text contains commas). */
export function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else quoted = !quoted;
    } else if (ch === "," && !quoted) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

type CotRow = {
  market_name: string;
  report_date: string;
  open_interest: number;
  groups: Record<
    string,
    {
      long: number;
      short: number;
      net: number;
      long_change: number;
      short_change: number;
      net_change: number;
    }
  >;
};

/**
 * Parses the TFF futures-only weekly file. Column order (CFTC TFF layout): 7 open interest; 8-19 long,
 * short, spread for dealer, asset manager, leveraged money, other reportable; 22-23 non-reportable long,
 * short; 24 change in open interest; 25-36 the changes of 8-19; 39-40 the changes of 22-23.
 */
export function parseTff(text: string): Map<string, CotRow> {
  const rows = new Map<string, CotRow>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const f = splitCsv(line);
    if (f.length < 41) continue;
    const n = (i: number) => Number(f[i]);
    const group = (long: number, short: number, dLong: number, dShort: number) => ({
      long: n(long),
      short: n(short),
      net: n(long) - n(short),
      long_change: n(dLong),
      short_change: n(dShort),
      net_change: n(dLong) - n(dShort),
    });
    const row: CotRow = {
      market_name: f[0] ?? "",
      report_date: f[2] ?? "",
      open_interest: n(7),
      groups: {
        dealer_intermediary: group(8, 9, 25, 26),
        asset_manager: group(11, 12, 28, 29),
        leveraged_funds: group(14, 15, 31, 32),
        other_reportable: group(17, 18, 34, 35),
        non_reportable_small_traders: group(22, 23, 39, 40),
      },
    };
    const numeric = [
      row.open_interest,
      ...Object.values(row.groups).flatMap((g) => [g.long, g.short, g.long_change, g.short_change]),
    ];
    if (numeric.some((v) => !Number.isFinite(v)) || !/^\d{4}-\d{2}-\d{2}$/.test(row.report_date)) continue;
    rows.set(f[3] ?? "", row);
  }
  return rows;
}

export function createFxCotTool(read: typeof fetchText = fetchText): Tool {
  return defineTool({
    name: "fx_cot_positioning",
    description:
      "Weekly institutional positioning in the futures of a symbol's currencies, from the CFTC Traders in Financial Futures report (latest week): long/short/net and weekly change for leveraged funds, asset managers, dealers and small traders, plus open interest. Covers the major currencies, the US Dollar Index and CME Bitcoin; gold is NOT covered (for XAUUSD only the USD side is returned). Positions are as of Tuesday and published Friday, so they lag price by 3-10 days. Futures positioning is quoted against USD (EUR futures long = long EUR vs USD). Not retail sentiment, not intraday flow.",
    kind: "data",
    parallelSafe: true,
    input: z.object({ symbol: z.string().min(3).max(32) }).strict(),
    output: z.unknown(),
    label: (input) => `${input.symbol} COT positioning`,
    run: async (input, context) => {
      const currencies = currenciesOf(input.symbol);
      const feed = await cached(read === fetchText ? "cot-tff" : null, COT_TTL_MS, async () => {
        const rows = parseTff(await read(COT_URL, context.signal));
        if (rows.size === 0) throw new Error("COT file had no readable rows");
        return [...rows.entries()];
      });
      const rows = new Map(feed.value);
      const markets = currencies.map((currency) => {
        const known = COT_CODES[currency];
        if (!known)
          return {
            currency,
            available: false,
            reason: COT_NOT_COVERED[currency] ?? `No CFTC financial futures contract mapped for ${currency}.`,
          };
        const row = rows.get(known.code);
        if (!row)
          return { currency, available: false, reason: `${known.market} not found in the latest CFTC file.` };
        return { currency, available: true, market: known.market, cftc_code: known.code, ...row };
      });
      const reportDate = markets.map((m) => ("report_date" in m ? m.report_date : undefined)).find(Boolean);
      const fetched = new Date(feed.fetchedAt).toISOString();
      return {
        payload: {
          symbol: input.symbol,
          currencies,
          source: COT_SOURCE,
          report_date_positions_as_of: reportDate ?? null,
          fetched_at_utc: fetched,
          ...(feed.stale ? { warning: `Refresh failed (${feed.error}); this copy is from ${fetched}.` } : {}),
          markets,
          reading_guide: [
            "Leveraged funds (hedge funds/CTAs) are the usual 'speculative positioning'; asset managers are slower real-money flows.",
            "For a pair quoted against USD (EURUSD, GBPUSD, BTCUSD) the non-USD side's futures positioning applies directly; for USDxxx pairs (USDJPY, USDCHF) a long xxx futures position is bearish for the pair.",
            "Extreme net positioning signals crowding risk, not timing. Data lags price by days.",
          ],
        },
        provenance: {
          source: COT_SOURCE,
          subject: currencies.join("/"),
          ...(reportDate ? { as_of: reportDate } : {}),
          notes: ["Weekly; positions as of Tuesday, released Friday."],
        },
        summary: `${currencies.join("/")}: CFTC positioning as of ${reportDate ?? "unknown"}.`,
      };
    },
  });
}
