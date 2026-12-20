// Backtest metrics for chronological arrays of signed R multiples.
// Pure module: no I/O, no side effects, input array is never mutated.

function fail(message, ErrorType = TypeError) {
  throw new ErrorType(message);
}

/**
 * Summarize a chronological array of finite signed R multiples.
 *
 * Returns:
 *   count, wins (> 0), losses (< 0), flat (=== 0), winRate (fraction or null when empty),
 *   netR (additive sum), meanR (null when empty), profitFactor (gross wins / |gross losses|,
 *   null when there are no losses), maxDrawdownR (positive drawdown from a peak starting at 0).
 *
 * Throws TypeError for non-array input or non-number entries,
 * RangeError for non-finite entries or arithmetic overflow.
 */
export function summarize(returns) {
  if (!Array.isArray(returns)) fail('returns must be an array');

  const count = returns.length;
  let wins = 0;
  let losses = 0;
  let flat = 0;
  let netR = 0;
  let winSum = 0;
  let lossSum = 0;
  let peak = 0;
  let maxDrawdownR = 0;

  for (let i = 0; i < count; i += 1) {
    const r = returns[i];
    if (typeof r !== 'number') fail(`returns[${i}] must be a number`);
    if (!Number.isFinite(r)) fail(`returns[${i}] must be finite`, RangeError);

    if (r > 0) {
      wins += 1;
      winSum += r;
      if (!Number.isFinite(winSum)) fail('win sum overflow', RangeError);
    } else if (r < 0) {
      losses += 1;
      lossSum += r;
      if (!Number.isFinite(lossSum)) fail('loss sum overflow', RangeError);
    } else {
      flat += 1;
    }

    netR += r;
    if (!Number.isFinite(netR)) fail('net R overflow', RangeError);

    if (netR > peak) peak = netR;
    const drawdown = peak - netR;
    if (!Number.isFinite(drawdown)) fail('drawdown overflow', RangeError);
    if (drawdown > maxDrawdownR) maxDrawdownR = drawdown;
  }

  const winRate = count === 0 ? null : wins / count;
  const meanR = count === 0 ? null : netR / count;

  let profitFactor = null;
  if (losses > 0) {
    profitFactor = winSum / Math.abs(lossSum);
    if (!Number.isFinite(profitFactor)) fail('profit factor overflow', RangeError);
  }

  return { count, wins, losses, flat, winRate, netR, meanR, profitFactor, maxDrawdownR };
}
