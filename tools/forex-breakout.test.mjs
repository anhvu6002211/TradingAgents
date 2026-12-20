import test from "node:test";
import assert from "node:assert/strict";
import { breakoutState } from "../dist/forex/breakout.js";

const PERIOD = { H1: 3_600_000, M15: 900_000 };
const BASE_END = Date.UTC(2026, 0, 15, 12, 0, 0);
const COLUMNS = ["time_utc", "open", "high", "low", "close", "tick_volume", "spread_points"];

// Bars 0..19 define the reference range: high 110, low 100.
const RANGE_BAR = [105, 110, 100, 105];
// Bars 20 (prior close) and 21 (signal) sit inside the range by default.
const INSIDE_BAR = [105, 108, 102, 105];

function makeFrame(tf, opts = {}) {
  const period = PERIOD[tf];
  const end = opts.end ?? BASE_END;
  const rows = [];
  for (let i = 0; i < 22; i++) {
    const [o, h, l, c] = opts.bars?.[i] ?? (i < 20 ? RANGE_BAR : INSIDE_BAR);
    rows.push([new Date(end - (22 - i) * period).toISOString(), o, h, l, c, 100, 5]);
  }
  const finalRows = opts.rows ? opts.rows(rows, period, end) : rows;
  return {
    quality: {
      valid: true,
      stale: false,
      last_closed_close_utc: new Date(end).toISOString(),
      last_closed_open_utc: new Date(end - period).toISOString(),
      closed_count: finalRows.length,
      ...opts.quality,
    },
    columns: opts.columns ?? COLUMNS,
    rows: finalRows,
  };
}

for (const tf of ["H1", "M15"]) {
  const period = PERIOD[tf];
  const cases = [
    ["NONE when price stays inside the range", {}, "NONE"],
    ["UP on close above range high", { bars: { 21: [105, 112, 104, 111] } }, "UP"],
    ["DOWN on close below range low", { bars: { 21: [104, 106, 98, 99] } }, "DOWN"],
    ["FAILED_UP on wick above high with close inside", { bars: { 21: [105, 112, 104, 108] } }, "FAILED_UP"],
    ["FAILED_UP on gap-up prior close", {
      bars: { 20: [106, 112, 105, 112], 21: [107, 109, 104, 108] },
    }, "FAILED_UP"],
    ["FAILED_DOWN on wick below low with close inside", { bars: { 21: [104, 106, 98, 102] } }, "FAILED_DOWN"],
    ["FAILED_DOWN on gap-down prior close", {
      bars: { 20: [99, 100, 98, 98], 21: [101, 103, 100, 101] },
    }, "FAILED_DOWN"],
    ["WHIPSAW when wicks pierce both sides", { bars: { 21: [105, 112, 98, 105] } }, "WHIPSAW"],
    ["WHIPSAW when prior close gaps above and wick pierces low", {
      bars: { 20: [106, 112, 105, 112], 21: [105, 108, 98, 104] },
    }, "WHIPSAW"],
    ["WHIPSAW when gap-down prior close and close above high", {
      bars: { 20: [99, 100, 98, 98], 21: [104, 112, 103, 111] },
    }, "WHIPSAW"],
    ["NONE when prior close, wick and close touch range high exactly", {
      bars: { 20: [108, 110, 105, 110], 21: [108, 110, 105, 110] },
    }, "NONE"],
    ["NONE when prior close, wick and close touch range low exactly", {
      bars: { 20: [102, 104, 100, 100], 21: [102, 104, 100, 100] },
    }, "NONE"],
    ["NONE when wick touches high but does not exceed it", {
      bars: { 21: [105, 110, 104, 108] },
    }, "NONE"],
    ["NONE when wick touches low but does not exceed it", {
      bars: { 21: [104, 106, 100, 102] },
    }, "NONE"],
    ["stale quality is UNAVAILABLE", { quality: { stale: true } }, "UNAVAILABLE"],
    ["invalid quality is UNAVAILABLE", { quality: { valid: false } }, "UNAVAILABLE"],
    ["quality errors are UNAVAILABLE", { quality: { errors: ["stale"] } }, "UNAVAILABLE"],
    ["closed_count mismatch is UNAVAILABLE", { quality: { closed_count: 21 } }, "UNAVAILABLE"],
    ["time gap in the 22-bar window is UNAVAILABLE", {
      rows: (rows) => {
        rows[10][0] = new Date(Date.parse(rows[10][0]) + period).toISOString();
        return rows;
      },
    }, "UNAVAILABLE"],
    ["missing bar is UNAVAILABLE", { rows: (rows) => rows.slice(1) }, "UNAVAILABLE"],
    ["more than 2000 rows is UNAVAILABLE", {
      rows: (rows) => [...Array.from({ length: 1979 }, () => null), ...rows],
    }, "UNAVAILABLE"],
    ["2000 rows with 22 valid trailing bars is NONE", {
      rows: (rows) => [...Array.from({ length: 1978 }, () => null), ...rows],
    }, "NONE"],
    ["OHLC high below close is UNAVAILABLE", { bars: { 21: [105, 106, 104, 112] } }, "UNAVAILABLE"],
    ["OHLC high below open is UNAVAILABLE", { bars: { 21: [112, 111, 104, 110] } }, "UNAVAILABLE"],
    ["OHLC low above open is UNAVAILABLE", { bars: { 21: [104, 112, 106, 111] } }, "UNAVAILABLE"],
    ["OHLC zero close is UNAVAILABLE", { bars: { 21: [105, 112, 104, 0] } }, "UNAVAILABLE"],
    ["OHLC negative low is UNAVAILABLE", { bars: { 21: [105, 112, -1, 111] } }, "UNAVAILABLE"],
    ["OHLC malformed range bar is UNAVAILABLE", { bars: { 5: [105, 99, 104, 105] } }, "UNAVAILABLE"],
    ["flat reference range is UNAVAILABLE", {
      rows: (rows) => {
        for (let i = 0; i < 20; i++) rows[i] = [rows[i][0], 105, 105, 105, 105, 100, 5];
        return rows;
      },
    }, "UNAVAILABLE"],
    ["fractional tick volume is UNAVAILABLE", {
      rows: (rows) => { rows[0][5] = 1.5; return rows; },
    }, "UNAVAILABLE"],
    ["null historical spread does not invalidate a price pattern", {
      rows: (rows) => { rows[0][6] = null; return rows; },
    }, "NONE"],
    ["wick through the high closing exactly on the high is a rejection", {
      bars: { 21: [108, 111, 104, 110] },
    }, "FAILED_UP"],
    ["negative spread is UNAVAILABLE", {
      rows: (rows) => { rows[0][6] = -1; return rows; },
    }, "UNAVAILABLE"],
    ["wrong tuple length is UNAVAILABLE", {
      rows: (rows) => { rows[0].push(1); return rows; },
    }, "UNAVAILABLE"],
    ["string price is UNAVAILABLE", {
      rows: (rows) => { rows[0][1] = "105"; return rows; },
    }, "UNAVAILABLE"],
    ["columns with open/high swapped are UNAVAILABLE", {
      columns: ["time_utc", "high", "open", "low", "close", "tick_volume", "spread_points"],
    }, "UNAVAILABLE"],
    ["columns missing spread are UNAVAILABLE", { columns: COLUMNS.slice(0, 6) }, "UNAVAILABLE"],
    ["columns with an extra entry are UNAVAILABLE", { columns: [...COLUMNS, "extra"] }, "UNAVAILABLE"],
    ["end not aligned to the timeframe is UNAVAILABLE", { end: BASE_END + 60_000 }, "UNAVAILABLE"],
    ["fractional-second end is UNAVAILABLE", {
      quality: { last_closed_close_utc: "2026-01-15T12:00:00.500Z" },
    }, "UNAVAILABLE"],
    ["last_closed_open_utc mismatch is UNAVAILABLE", {
      quality: { last_closed_open_utc: new Date(BASE_END - 2 * period).toISOString() },
    }, "UNAVAILABLE"],
    ["non-ISO last_closed_close_utc is UNAVAILABLE", {
      quality: { last_closed_close_utc: "not-a-date" },
    }, "UNAVAILABLE"],
    ["timezone-less last_closed_close_utc is UNAVAILABLE", {
      quality: { last_closed_close_utc: "2026-01-15T12:00:00" },
    }, "UNAVAILABLE"],
    ["row timestamp off the grid is UNAVAILABLE", {
      rows: (rows, p) => {
        rows[0][0] = new Date(Date.parse(rows[0][0]) + p).toISOString();
        return rows;
      },
    }, "UNAVAILABLE"],
  ];

  for (const [name, opts, expected] of cases) {
    test(`${tf}: ${name}`, () => {
      assert.equal(breakoutState(makeFrame(tf, opts), tf), expected);
    });
  }
}

test("H1 rejects an M15-aligned end while M15 accepts it", () => {
  const end = BASE_END + PERIOD.M15;
  const up = { bars: { 21: [105, 112, 104, 111] } };
  assert.equal(breakoutState(makeFrame("H1", { ...up, end }), "H1"), "UNAVAILABLE");
  assert.equal(breakoutState(makeFrame("M15", { ...up, end }), "M15"), "UP");
});

test("H1-aligned bars are UNAVAILABLE when evaluated as M15", () => {
  assert.equal(breakoutState(makeFrame("H1"), "M15"), "UNAVAILABLE");
});

test("missing or non-object frame is UNAVAILABLE", () => {
  assert.equal(breakoutState(null, "H1"), "UNAVAILABLE");
  assert.equal(breakoutState(undefined, "H1"), "UNAVAILABLE");
  assert.equal(breakoutState({}, "H1"), "UNAVAILABLE");
  assert.equal(breakoutState({ ...makeFrame("H1"), rows: null }, "H1"), "UNAVAILABLE");
});
