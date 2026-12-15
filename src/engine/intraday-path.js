'use strict';

const { toCandleTuple } = require('./orderblocks');

const IST_MS = 5.5 * 3600 * 1000;
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_CLOSE_MIN = 15 * 60 + 30;

const istDate = sec => new Date(sec * 1000 + IST_MS).toISOString().slice(0, 10);
const istMinute = sec => {
  const d = new Date(sec * 1000 + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

/**
 * A stock's real intraday path for the funnel lanes, compact enough to send for every stock:
 * today's regular-session candles as basis points from the previous close.
 *
 *   { iv: candle minutes, t0: IST minute-of-day of the first candle's start,
 *     o: first candle's open (bp), c: [each candle's close (bp)] }
 *
 * Accepts Tredye tuples or Upstox candle objects. Returns null when there is no usable data.
 */
function compactIntradayPath(candles, prevClose, intervalMin = 3, { day = null } = {}) {
  const prev = Number(prevClose);
  if (!Array.isArray(candles) || !candles.length || !(prev > 0)) return null;
  const tuples = candles
    .map(toCandleTuple)
    .filter(c => c && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Number.isFinite(c[4]) && c[4] > 0)
    .sort((a, b) => a[0] - b[0]);
  if (!tuples.length) return null;
  // `day` pins the session (e.g. today in IST): candles from any other day are never a lane path
  const session = day || istDate(tuples[tuples.length - 1][0]);
  const today = tuples.filter(c => {
    if (istDate(c[0]) !== session) return false;
    const m = istMinute(c[0]);
    return m >= SESSION_OPEN_MIN && m < SESSION_CLOSE_MIN;
  });
  if (!today.length) return null;
  const bp = p => Math.round((p / prev - 1) * 10000);
  return {
    iv: Number(intervalMin) || 3,
    t0: istMinute(today[0][0]),
    o: bp(today[0][1]),
    c: today.map(c => bp(c[4])),
  };
}

module.exports = { compactIntradayPath };
