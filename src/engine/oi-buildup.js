'use strict';

/**
 * Open-interest change and build-up from stock futures.
 *
 * A stock's OI is summed over its near + next-month futures. Its change is measured against the close
 * of the session before the one on screen (from Upstox daily candles, which match NSE's bhavcopy), and
 * the build-up is the usual price × OI quadrant:
 *
 *   price up,   OI up   → LONG BUILD-UP    (new longs)
 *   price down, OI up   → SHORT BUILD-UP   (new shorts)
 *   price up,   OI down → SHORT COVERING   (shorts exiting)
 *   price down, OI down → LONG UNWINDING   (longs exiting)
 */

const istDayOf = ms => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/** Compact a contract's daily candles (oldest first, `{ ts, c, oi }`) to `[{ d, oi, c }]`. */
function dailyOiSeries(candles) {
  if (!Array.isArray(candles)) return [];
  return candles
    .filter(k => k && Number.isFinite(k.ts) && Number(k.oi) > 0)
    .map(k => ({ d: istDayOf(k.ts), oi: Number(k.oi), c: Number(k.c) || null }));
}

/** OI at the close of the last session before `day` (yyyy-mm-dd); 0 when the contract did not exist yet. */
function oiBefore(series, day) {
  let oi = 0;
  for (const r of series || []) if (r.d < day) oi = r.oi;
  return oi;
}

/** OI at the close of `day` itself, or null when that session has no daily candle (yet). */
function oiOn(series, day) {
  const r = (series || []).find(x => x.d === day);
  return r ? r.oi : null;
}

function buildupOf(priceChgPct, oiChgPct) {
  if (!Number.isFinite(priceChgPct) || !Number.isFinite(oiChgPct)) return null;
  const up = priceChgPct >= 0;
  if (oiChgPct >= 0) return up ? 'LONG BUILD-UP' : 'SHORT BUILD-UP';
  return up ? 'SHORT COVERING' : 'LONG UNWINDING';
}

/**
 * One stock's OI picture for session `day`.
 * - `contracts`: its active futures `[{ key }]`
 * - `seriesByKey`: daily OI series per contract key
 * - `live`: summed live OI from the feed (`{ oi }`) or null
 * The session's own official close OI (its daily candle, published by NSE after the close) wins over
 * the live figure: the exchange's live OI drifts from the official one during the day (SWIGGY Dec fut,
 * 11 Dec 2026: live 126,987,150 at the close vs official 100,754,600), but each session opens at the
 * previous official close, so live vs previous close is the right reading while it trades.
 * Returns `{ oi, prevOi, oiChgPct, buildup, src: 'CLOSE' | 'LIVE' }` or null.
 */
function stockOi({ contracts, seriesByKey, live, day, priceChgPct }) {
  if (!Array.isArray(contracts) || !contracts.length) return null;
  let prevOi = 0;
  for (const f of contracts) {
    const s = seriesByKey?.[f.key];
    if (!s) return null; // history not fetched yet for one contract: no partial answer
    prevOi += oiBefore(s, day);
  }
  if (!(prevOi > 0)) return null;
  let oi = 0;
  for (const f of contracts) {
    const v = oiOn(seriesByKey[f.key], day);
    if (v === null) {
      oi = null;
      break;
    }
    oi += v;
  }
  let src = 'CLOSE';
  if (oi === null) {
    if (!(live && live.oi > 0)) return null;
    oi = live.oi;
    src = 'LIVE';
  }
  const oiChgPct = Number((((oi - prevOi) / prevOi) * 100).toFixed(2));
  return { oi, prevOi, oiChgPct, buildup: buildupOf(Number(priceChgPct), oiChgPct), src };
}

module.exports = { dailyOiSeries, oiBefore, oiOn, buildupOf, stockOi, istDayOf };
