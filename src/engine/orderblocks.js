'use strict';

const { formatISTTime } = require('../market/hours');

/**
 * Exact port of Tredye's `sp(candles)` Order Block detection algorithm
 * from `42elg8__kgrje.js`!
 *
 * Each candle tuple is: `[t, open, high, low, close, volume, delta, cvd]`
 *   index 0: unix timestamp (seconds)
 *   index 1: open
 *   index 2: high
 *   index 3: low
 *   index 4: close
 *   index 5: volume
 *   index 6: delta
 *   index 7: cvd
 *
 * Bullish OB (`bull: true`):
 *   Last down candle (`close < open`) before a 1–3 candle impulse move whose max close
 *   breaks above the highest high of the preceding 7 candles (`slice(max(0, l-6), l+1)`)
 *   and moves at least `1.8 * avgCandleRange` from the OB candle's low.
 *
 * Bearish OB (`bull: false`):
 *   Last up candle (`close > open`) before a 1–3 candle impulse move whose min close
 *   breaks below the lowest low of the preceding 7 candles and moves at least
 *   `1.8 * avgCandleRange` from the OB candle's high.
 *
 * No lookahead: `avgCandleRange` is a TRAILING average of the `atrLookback` (default 14)
 * candles before the OB candle, not the whole session. The original port averaged
 * every candle in the array, so a 10:00 block's impulse threshold (and `str`) kept
 * changing as later candles printed — blocks could appear/disappear intraday, and any
 * backtest saw the future.
 */
/**
 * Candles arrive as Tredye tuples `[tSec, o, h, l, c, v, …]` or as Upstox objects
 * `{ ts (ms), o, h, l, c, v }`. Normalise to tuples so both reach the same rules — the object
 * shape used to make every index read `undefined` and silently yield no blocks.
 */
function toCandleTuple(c) {
  if (Array.isArray(c)) return c;
  if (!c || typeof c !== 'object') return null;
  const t = c.ts !== undefined ? Math.floor(Number(c.ts) / 1000) : Number(c.t ?? c.time ?? 0);
  return [t, Number(c.o ?? c.open), Number(c.h ?? c.high), Number(c.l ?? c.low), Number(c.c ?? c.close), Number(c.v ?? c.volume ?? 0)];
}

function detectOrderBlocks(rawCandles = [], options = {}) {
  if (!Array.isArray(rawCandles) || rawCandles.length < 8) return [];
  const candles = rawCandles.map(toCandleTuple).filter(c => c && Number.isFinite(c[2]) && Number.isFinite(c[3]));
  if (candles.length < 8) return [];
  const maxBlocks = options.maxBlocks ?? 4;
  const atrLookback = Math.max(1, options.atrLookback ?? 14);

  // Prefix sums of candle ranges for O(1) trailing averages
  const rangePrefix = [0];
  for (const c of candles) rangePrefix.push(rangePrefix[rangePrefix.length - 1] + Math.max(0, c[2] - c[3]));
  const trailingAvgRange = l => {
    const start = Math.max(0, l - atrLookback);
    const count = l - start;
    const avg = count > 0 ? (rangePrefix[l] - rangePrefix[start]) / count : 0;
    // Fallback for perfectly flat history: 0.05% of the OB candle's close
    return avg > 0 ? avg : Math.max(1e-6, Math.abs(candles[l][4]) * 0.0005);
  };

  const candidates = [];
  for (let l = 3; l < candles.length - 1; l++) {
    const r = candles[l];
    const avgRange = trailingAvgRange(l);
    const prevWindow = candles.slice(Math.max(0, l - 6), l + 1);
    const nextWindow = candles.slice(l + 1, l + 4);

    for (const bull of [true, false]) {
      // Bullish OB requires a down candle; Bearish OB requires an up candle
      if (bull ? r[4] >= r[1] : r[4] <= r[1]) continue;

      const extremeClose = bull
        ? Math.max(...nextWindow.map(c => c[4]))
        : Math.min(...nextWindow.map(c => c[4]));

      const brokeStructure = bull
        ? extremeClose > Math.max(...prevWindow.map(c => c[2]))
        : extremeClose < Math.min(...prevWindow.map(c => c[3]));

      const move = bull ? extremeClose - r[3] : r[2] - extremeClose;
      if (!brokeStructure || move < 1.8 * avgRange) continue;

      const breakIdx = l + 1 + nextWindow.findIndex(c => c[4] === extremeClose);
      const top = r[2];
      const bot = r[3];
      const postBreakCandles = candles.slice(breakIdx + 1);

      // Tredye's exact mitigation flag: did any candle after break touch into the zone?
      const mit = postBreakCandles.some(c => (bull ? c[3] <= top : c[2] >= bot));

      // Did any candle after break close beyond the invalidation edge of the OB?
      const invalidated = postBreakCandles.some(c => (bull ? c[4] < bot : c[4] > top));

      // Total volume of OB candle + impulse candles up to breakIdx
      const vol = nextWindow
        .slice(0, breakIdx - l)
        .reduce((sum, c) => sum + c[5], r[5]);

      candidates.push({
        bull,
        side: bull ? 'BULL' : 'BEAR',
        action: bull ? 'BUY' : 'SELL',
        i: l,
        t: r[0],
        timeIST: formatISTTime(r[0]),
        top: Number(top.toFixed(2)),
        bot: Number(bot.toFixed(2)),
        mid: Number(((top + bot) / 2).toFixed(2)),
        vol,
        str: Number((move / avgRange).toFixed(2)),
        mit,
        invalidated,
        breakIdx,
      });
    }
  }

  // Exact Tredye deduplication and sorting: unmitigated first, then highest str
  candidates.sort((a, b) => Number(a.mit) - Number(b.mit) || b.str - a.str);

  const selected = [];
  for (const ob of candidates) {
    const overlaps = selected.some(
      existing =>
        existing.bull === ob.bull &&
        ob.bot <= existing.top &&
        ob.top >= existing.bot
    );
    if (!overlaps && selected.length < maxBlocks) {
      selected.push(ob);
    }
  }

  return selected;
}

/**
 * Computes distance % from `ltp` to an order block `[bot, top]`.
 * Returns 0 when `bot <= ltp <= top` (price is inside the zone).
 */
function computeOBDistance(ltp, ob) {
  if (!ltp || !ob) return null;
  if (ltp >= ob.bot && ltp <= ob.top) {
    return 0;
  }
  if (ltp > ob.top) {
    return Number((((ltp - ob.top) / ltp) * 100).toFixed(3));
  }
  return Number((((ob.bot - ltp) / ltp) * 100).toFixed(3));
}

/**
 * Locates the actionable Order Block for a stock given its flow direction (`BULL` or `BEAR`).
 *
 * - For `BULL` flow (looking for a BUY setup):
 *   Finds Bullish OBs (`bull === true`) that are NOT invalidated (`ltp >= bot` and `!invalidated`),
 *   preferring:
 *     1. Price currently IN ZONE (`bot <= ltp <= top`)
 *     2. Nearest untested Bullish OB at or below price (`ob.top <= ltp * 1.003`)
 *     3. Nearest retested-but-holding Bullish OB below price
 *
 * - For `BEAR` flow (looking for a SELL setup):
 *   Finds Bearish OBs (`bull === false`) that are NOT invalidated (`ltp <= top` and `!invalidated`),
 *   preferring:
 *     1. Price currently IN ZONE (`bot <= ltp <= top`)
 *     2. Nearest untested Bearish OB at or above price (`ob.bot >= ltp * 0.997`)
 *     3. Nearest retested-but-holding Bearish OB above price
 */
/**
 * Block-quality rules from the 3-month retest backtest (docs/ORDER_BLOCK_BACKTEST.md) and the
 * live edge report. A block's `quality` (0–100) only ranks blocks and scales the setup score;
 * hard filters remove blocks that are too far away or too wide to trade.
 */
const OB_RULES = {
  maxDistPct: 1.5, // live alerts: blocks further than this never came back the same day
  maxZoneAtr: 2.5, // wider zones lost money in every slice
  idealZoneAtr: [0.5, 1.5],
  staleBars: 60, // retests 60+ bars after the block formed did worst
  agingBars: 30,
  strongImpulse: 5, // str ≥ 5 did worse, ≥ 8 much worse (the old ranking preferred them)
  extremeImpulse: 8,
  stopAtr: 0.5, // reference stop: 0.5 × ATR beyond the far edge
  lateMinuteIST: 14 * 60 + 30, // follow-through halves after 14:30
  atrLookback: 14,
};

function istMinute(ms) {
  const d = new Date(Number(ms) + 5.5 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/**
 * Scores one enriched block. Returns { quality, notes } where notes name each penalty.
 * @param {object} ctx { atr, ageBars, ltp, vwap, nowMs }
 */
function scoreOBQuality(ob, ctx) {
  let q = 100;
  const notes = [];
  const zoneAtr = ctx.atr > 0 ? (ob.top - ob.bot) / ctx.atr : null;
  if (zoneAtr !== null) {
    if (zoneAtr < OB_RULES.idealZoneAtr[0]) {
      q -= 10;
      notes.push('thin zone');
    } else if (zoneAtr >= OB_RULES.idealZoneAtr[1]) {
      q -= 10;
      notes.push('wide zone');
    }
  }
  if (ctx.ageBars >= OB_RULES.staleBars) {
    q -= 25;
    notes.push('stale');
  } else if (ctx.ageBars >= OB_RULES.agingBars) {
    q -= 10;
    notes.push('aging');
  }
  if (ob.str >= OB_RULES.extremeImpulse) {
    q -= 35;
    notes.push('extreme impulse');
  } else if (ob.str >= OB_RULES.strongImpulse) {
    q -= 20;
    notes.push('strong impulse');
  }
  if (ctx.vwap > 0 && ctx.ltp > 0) {
    const withVwap = ob.bull ? ctx.ltp > ctx.vwap : ctx.ltp < ctx.vwap;
    if (!withVwap) {
      q -= 15;
      notes.push('against VWAP');
    }
  }
  if (ctx.nowMs && istMinute(ctx.nowMs) >= OB_RULES.lateMinuteIST) {
    q -= 15;
    notes.push('after 14:30');
  }
  return { quality: Math.max(0, q), notes, zoneAtr: zoneAtr === null ? null : Number(zoneAtr.toFixed(2)) };
}

/**
 * The live feed's last candle may still be forming: detecting on it lets a block appear and
 * vanish within the minute (the backtest only ever uses closed candles).
 */
function closedCandles(candles, candleMin, nowMs) {
  const tuples = (candles || []).map(toCandleTuple).filter(Boolean);
  if (!tuples.length || !nowMs) return tuples;
  const last = tuples[tuples.length - 1];
  const closesAt = (Number(last[0]) + Number(candleMin || 3) * 60) * 1000;
  return closesAt > nowMs ? tuples.slice(0, -1) : tuples;
}

function locateActionableOB(stock, detailStock, flowInfo, opts = {}) {
  const ltp = stock?.ltp ?? detailStock?.ltp ?? 0;
  const nowMs = opts.nowMs ?? Date.now();
  const candles = closedCandles(detailStock?.candles || [], detailStock?.candle_min, nowMs);
  const allOBs = detectOrderBlocks(candles, { maxBlocks: 6 });
  const levels = detailStock?.levels || stock?.levels || [];
  const maxDistPct = opts.maxDistPct ?? OB_RULES.maxDistPct;
  const vwap = Number(stock?.vwap ?? detailStock?.vwap ?? 0);
  // current ATR: trailing average range of the last closed candles
  const tail = candles.slice(-OB_RULES.atrLookback);
  const atr = tail.length ? tail.reduce((s, c) => s + Math.max(0, c[2] - c[3]), 0) / tail.length : 0;

  const enrichedOBs = allOBs.map(ob => {
    const distPct = computeOBDistance(ltp, ob);
    const inZone = ltp >= ob.bot && ltp <= ob.top;
    // Is price on the valid side of the OB?
    const onValidSide = ob.bull ? ltp >= ob.bot : ltp <= ob.top;
    let status = 'UNTESTED';
    if (inZone && !ob.invalidated) {
      status = 'IN_ZONE';
    } else if (!ob.mit) {
      status = 'UNTESTED';
    } else if (ob.mit && !ob.invalidated && onValidSide) {
      status = 'RETESTED_HELD';
    } else {
      status = 'MITIGATED';
    }
    const ageBars = Number.isFinite(ob.breakIdx) ? candles.length - 1 - ob.breakIdx : 0;
    const { quality, notes, zoneAtr } = scoreOBQuality(ob, { atr, ageBars, ltp, vwap, nowMs });
    return {
      ...ob,
      distPct,
      inZone,
      onValidSide,
      status,
      ageBars,
      zoneAtr,
      quality,
      qualityNotes: notes,
    };
  });

  const pickBestForSide = isBullSide => {
    const valid = enrichedOBs.filter(
      ob =>
        ob.bull === isBullSide &&
        ob.onValidSide &&
        !ob.invalidated &&
        ob.status !== 'MITIGATED' &&
        // too far to come back the same session, or too wide to trade
        (ob.distPct === null || ob.distPct <= maxDistPct) &&
        (ob.zoneAtr === null || ob.zoneAtr < OB_RULES.maxZoneAtr)
    );
    // status first (in zone, then fresh, then retested), then block quality (freshness, impulse,
    // width, VWAP side, time), then distance. Impulse size no longer earns priority.
    valid.sort((a, b) => {
      const rankStatus = s => (s === 'IN_ZONE' ? 0 : s === 'UNTESTED' ? 1 : 2);
      return rankStatus(a.status) - rankStatus(b.status) || b.quality - a.quality || (a.distPct ?? 999) - (b.distPct ?? 999);
    });
    return valid[0] || null;
  };

  const bestBullOB = pickBestForSide(true);
  const bestBearOB = pickBestForSide(false);

  const wantBull = flowInfo?.side === 'BULL' ? true : flowInfo?.side === 'BEAR' ? false : null;
  let primaryOB = null;

  if (wantBull === true) {
    primaryOB = bestBullOB;
  } else if (wantBull === false) {
    primaryOB = bestBearOB;
  } else {
    primaryOB = enrichedOBs[0] || null;
  }

  const findLevel = label => levels.find(l => l.label === label)?.price ?? null;
  const keyLevels = {
    s1: findLevel('S1'),
    s2: findLevel('S2'),
    r1: findLevel('R1'),
    r2: findLevel('R2'),
    vah: stock?.vah ?? detailStock?.vah ?? null,
    val: stock?.val ?? detailStock?.val ?? null,
    vwap: stock?.vwap ?? detailStock?.vwap ?? null,
    poc: stock?.poc ?? detailStock?.poc ?? null,
  };

  // Reference levels (for review only — never automated execution)
  let referencePlan = null;
  if (primaryOB && ltp) {
    const isBuy = primaryOB.bull;
    const zoneWidth = Math.max(primaryOB.top - primaryOB.bot, ltp * 0.0015);
    // stop 0.5 × ATR beyond the far edge (backtest: better than 0.25 × zone); zone-based if no ATR
    const pad = atr > 0 ? atr * OB_RULES.stopAtr : zoneWidth * 0.25;
    const invalidation = isBuy
      ? Number((primaryOB.bot - pad).toFixed(2))
      : Number((primaryOB.top + pad).toFixed(2));

    const t1 = isBuy
      ? keyLevels.r1 || stock?.vah || Number((primaryOB.top + zoneWidth * 2).toFixed(2))
      : keyLevels.s1 || stock?.val || Number((primaryOB.bot - zoneWidth * 2).toFixed(2));
    const t2 = isBuy
      ? keyLevels.r2 || Number((primaryOB.top + zoneWidth * 3.5).toFixed(2))
      : keyLevels.s2 || Number((primaryOB.bot - zoneWidth * 3.5).toFixed(2));

    referencePlan = {
      action: isBuy ? 'BUY ZONE (Bullish OB)' : 'SELL ZONE (Bearish OB)',
      shortAction: isBuy ? 'BUY OB' : 'SELL OB',
      zoneText: `₹${primaryOB.bot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}–₹${primaryOB.top.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      bot: primaryOB.bot,
      top: primaryOB.top,
      mid: primaryOB.mid,
      invalidation: Number(invalidation.toFixed(2)),
      target1: t1 ? Number(Number(t1).toFixed(2)) : null,
      target2: t2 ? Number(Number(t2).toFixed(2)) : null,
      vwap: keyLevels.vwap,
      poc: keyLevels.poc,
    };
  } else if (stock?.ob && (stock.ob.bull > 0 || stock.ob.bear > 0)) {
    // Fallback if shard candles haven't been fetched yet, using summary ob metadata
    const isBuy = flowInfo?.side !== 'BEAR';
    const nearPct = stock.ob.near ?? null;
    const estEdge = nearPct !== null && ltp
      ? Number((isBuy ? ltp * (1 - nearPct / 100) : ltp * (1 + nearPct / 100)).toFixed(2))
      : null;
    referencePlan = {
      action: isBuy ? 'BUY ZONE (Bullish OB)' : 'SELL ZONE (Bearish OB)',
      shortAction: isBuy ? 'BUY OB' : 'SELL OB',
      zoneText: estEdge ? `~₹${estEdge.toLocaleString('en-IN')}` : 'Fetching OB zone…',
      bot: estEdge,
      top: estEdge,
      mid: estEdge,
      invalidation: null,
      target1: levels.find(l => l.label === (isBuy ? 'R1' : 'S1'))?.price ?? null,
      target2: levels.find(l => l.label === (isBuy ? 'R2' : 'S2'))?.price ?? null,
      vwap: stock.vwap,
      poc: stock.poc,
    };
  }

  return {
    allOBs: enrichedOBs.slice(0, 4),
    primaryOB,
    bestBullOB,
    bestBearOB,
    keyLevels,
    referencePlan,
    summaryOB: stock?.ob || null,
  };
}

module.exports = {
  OB_RULES,
  detectOrderBlocks,
  computeOBDistance,
  locateActionableOB,
  scoreOBQuality,
  closedCandles,
  toCandleTuple,
};

