'use strict';

/**
 * Order-flow inputs computed from a stock's own intraday tape (1-minute candles), so the 5 flow
 * checks and the strength score can run on today's data when the order-flow feed is stale.
 *
 *   poc     price with the most traded volume (each bar's volume spread evenly over its high–low)
 *   cvd     cumulative volume delta by the bar tick rule: a bar closing above its open (or, if
 *           flat, above the previous close) counts as buying, below as selling — the standard
 *           approximation when only OHLCV is known
 *   buyPct  up-volume share of all volume with a side, in %
 *   volume  total volume
 *
 * Candle tuple: [tSec, open, high, low, close, volume]. Returns null with fewer than `minBars`.
 */
function tapeFlowStats(candles, { bins = 60, minBars = 5 } = {}) {
  if (!Array.isArray(candles)) return null;
  const bars = candles.filter(c => Array.isArray(c) && Number.isFinite(c[2]) && Number.isFinite(c[3]) && Number.isFinite(c[4]) && c[5] > 0);
  if (bars.length < minBars) return null;

  let lo = Infinity, hi = -Infinity, volume = 0, pv = 0, up = 0, down = 0, cvd = 0;
  let prevClose = null;
  for (const c of bars) {
    lo = Math.min(lo, c[3]);
    hi = Math.max(hi, c[2]);
    volume += c[5];
    pv += ((c[2] + c[3] + c[4]) / 3) * c[5];
    const dir = c[4] > c[1] ? 1 : c[4] < c[1] ? -1 : prevClose === null ? 0 : c[4] > prevClose ? 1 : c[4] < prevClose ? -1 : 0;
    if (dir > 0) up += c[5];
    else if (dir < 0) down += c[5];
    cvd += dir * c[5];
    prevClose = c[4];
  }

  // volume at price over `bins` equal bands of the day's range
  const span = hi - lo;
  let poc;
  if (!(span > 0)) poc = lo;
  else {
    const vap = new Float64Array(bins);
    const step = span / bins;
    for (const c of bars) {
      const a = (c[3] - lo) / step, b = (c[2] - lo) / step;
      if (b - a < 1e-9) { vap[Math.min(bins - 1, Math.floor(a))] += c[5]; continue; }
      for (let k = Math.max(0, Math.floor(a)); k <= Math.min(bins - 1, Math.floor(b)); k++) {
        const ov = Math.min(b, k + 1) - Math.max(a, k);
        if (ov > 0) vap[k] += c[5] * ov / (b - a);
      }
    }
    let best = 0;
    for (let k = 1; k < bins; k++) if (vap[k] > vap[best]) best = k;
    poc = lo + (best + 0.5) * step;
  }

  return {
    poc: Math.round(poc * 100) / 100,
    vwap: volume > 0 ? Math.round((pv / volume) * 100) / 100 : null,
    cvd: Math.round(cvd),
    buyPct: up + down > 0 ? Math.round((up / (up + down)) * 10000) / 100 : null,
    volume: Math.round(volume),
    bars: bars.length,
  };
}

module.exports = { tapeFlowStats };
