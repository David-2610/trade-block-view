'use strict';

/**
 * Causal order-block backtest: replays one session bar by bar and scores every block's retests.
 *
 * Detection mirrors `detectOrderBlocks` (src/engine/orderblocks.js) candidate rules — last opposite
 * candle before a 1–3 candle impulse whose extreme close breaks the prior 7-candle extreme and
 * moves ≥ 1.8 × the trailing average range — but each block is only "born" at the first bar where
 * those rules can be evaluated from closed candles. Nothing after the birth bar is used to decide
 * that a block exists, and nothing at or after the touch bar is used for its features.
 *
 * A trade is a resting limit at the zone's proximal edge (bull: top, bear: bottom), filled on the
 * first bar that trades into the zone. Conservative fills: on the fill bar only the stop can be
 * hit; on later bars, a bar that spans both stop and target counts the STOP first. Every trade is
 * closed at the session's last bar. Results are in R (risk = |entry − stop|).
 *
 * Candle tuple: [tSec, open, high, low, close, volume] (same as detectOrderBlocks).
 */

const IMPULSE_K = 1.8;
const ATR_LOOKBACK = 14;
const HORIZON_BARS = 10; // 30 minutes on 3-minute candles

function trailingAvg(arr, end, n, pick) {
  const start = Math.max(0, end - n);
  if (end <= start) return 0;
  let s = 0;
  for (let i = start; i < end; i++) s += pick(arr[i]);
  return s / (end - start);
}

const range = c => Math.max(0, c[2] - c[3]);

/** Blocks as they become visible: { side, i, born, top, bot, wickTop, wickBot, bodyTop, bodyBot, str, volRatio, fvg } */
function findBlocksCausal(day) {
  const out = [];
  const n = day.length;
  for (let l = 3; l < n - 1; l++) {
    const r = day[l];
    let avgRange = trailingAvg(day, l, ATR_LOOKBACK, range);
    if (!(avgRange > 0)) avgRange = Math.max(1e-6, Math.abs(r[4]) * 0.0005);
    const prev = day.slice(Math.max(0, l - 6), l + 1);
    const prevHi = Math.max(...prev.map(c => c[2]));
    const prevLo = Math.min(...prev.map(c => c[3]));
    for (const bull of [true, false]) {
      if (bull ? r[4] >= r[1] : r[4] <= r[1]) continue;
      // earliest bar k (l+1..l+3) at which the impulse rule is met from closed candles
      let born = -1;
      let extreme = bull ? -Infinity : Infinity;
      for (let k = l + 1; k <= Math.min(l + 3, n - 1); k++) {
        extreme = bull ? Math.max(extreme, day[k][4]) : Math.min(extreme, day[k][4]);
        const broke = bull ? extreme > prevHi : extreme < prevLo;
        const move = bull ? extreme - r[3] : r[2] - extreme;
        if (broke && move >= IMPULSE_K * avgRange) {
          born = k;
          break;
        }
      }
      if (born < 0) continue;
      const move = bull ? extreme - r[3] : r[2] - extreme;
      const avgVol = trailingAvg(day, l, ATR_LOOKBACK, c => c[5]) || 0;
      const impVol = day.slice(l, born + 1).reduce((s, c) => s + c[5], 0) / (born - l + 1);
      // fair-value gap inside the impulse (candle l vs l+2), only if l+2 is already closed at birth
      const fvg = born >= l + 2 && (bull ? day[l + 2][3] > r[2] : day[l + 2][2] < r[3]);
      out.push({
        side: bull ? 'BULL' : 'BEAR',
        bull,
        i: l,
        born,
        wickTop: r[2],
        wickBot: r[3],
        bodyTop: Math.max(r[1], r[4]),
        bodyBot: Math.min(r[1], r[4]),
        str: move / avgRange,
        volRatio: avgVol > 0 ? impVol / avgVol : null,
        fvg,
        atrAtBirth: avgRange,
      });
    }
  }
  return out;
}

function sessionVwapBefore(day, j) {
  let pv = 0;
  let v = 0;
  for (let i = 0; i < j; i++) {
    const c = day[i];
    pv += ((c[2] + c[3] + c[4]) / 3) * c[5];
    v += c[5];
  }
  return v > 0 ? pv / v : null;
}

/**
 * Simulates one filled trade from bar j (the touch bar). Returns outcome fields in R.
 */
function simulate(day, j, bull, entry, stop) {
  const R = Math.abs(entry - stop);
  const dir = bull ? 1 : -1;
  const n = day.length;
  const res = { R, firstHit: { 1: null, 1.5: null, 2: null }, mfeR: 0, maeR: 0 };
  const targets = [1, 1.5, 2];
  let stopped = false;
  let stopBar = -1;
  for (let b = j; b < n; b++) {
    const c = day[b];
    // on the fill bar the extreme may have printed before the fill: only its close counts in our favour
    const fav = b === j ? dir * (c[4] - entry) : bull ? c[2] - entry : entry - c[3];
    const adv = bull ? entry - c[3] : c[2] - entry;
    const stopHit = bull ? c[3] <= stop : c[2] >= stop;
    if (!stopped) {
      if (b > j) {
        // target may print only if this bar does not also take the stop (stop counted first)
        for (const t of targets) {
          if (res.firstHit[t] === null && !stopHit && fav >= t * R) res.firstHit[t] = 'T';
        }
      }
      res.mfeR = Math.max(res.mfeR, (stopHit ? Math.min(fav, 0) : fav) / R);
      res.maeR = Math.max(res.maeR, Math.min(adv, R) / R);
      if (stopHit) {
        stopped = true;
        stopBar = b;
        for (const t of targets) if (res.firstHit[t] === null) res.firstHit[t] = 'S';
      }
    }
    if (b === j + HORIZON_BARS) res.ret30R = (dir * (c[4] - entry)) / R;
  }
  const last = day[n - 1][4];
  res.eodR = stopped ? -1 : (dir * (last - entry)) / R;
  res.eodPct = stopped ? (-R / entry) * 100 : ((dir * (last - entry)) / entry) * 100;
  for (const t of targets) if (res.firstHit[t] === null) res.firstHit[t] = 'N'; // neither by the close
  // expectancy of "target t, else stop, else exit at close"
  res.exp = {};
  for (const t of targets) {
    res.exp[t] = res.firstHit[t] === 'T' ? t : res.firstHit[t] === 'S' ? -1 : res.eodR;
  }
  res.stopBar = stopBar;
  return res;
}

/**
 * Every retest of every block in one session, for each zone / stop variant.
 * @returns array of events
 */
function backtestDay(day, { symbol = '', date = '', zones = ['wick', 'body'], stops = ['zone25', 'atr50'], maxTouches = 2, rng = Math.random } = {}) {
  if (!Array.isArray(day) || day.length < 20) return [];
  const blocks = findBlocksCausal(day);
  const events = [];
  const n = day.length;
  const open0 = day[0][1];

  for (const zoneKind of zones) {
    const active = [];
    for (const blk of blocks) {
      const top = zoneKind === 'body' ? blk.bodyTop : blk.wickTop;
      const bot = zoneKind === 'body' ? blk.bodyBot : blk.wickBot;
      if (!(top > bot)) continue;
      // keep the earlier block when a new same-side zone overlaps one that is still live at birth
      const overlaps = active.some(
        a => a.bull === blk.bull && a.deadAt > blk.born && bot <= a.top && top >= a.bot && a.born <= blk.born
      );
      const rec = { ...blk, top, bot, deadAt: n };
      if (overlaps) continue;
      active.push(rec);

      let touches = 0;
      let inZonePrev = false;
      let excursion = 0; // furthest move away from the zone since birth / last exit, in ATR
      for (let j = blk.born + 1; j < n && touches < maxTouches; j++) {
        const c = day[j];
        const touch = blk.bull ? c[3] <= top : c[2] >= bot;
        if (!touch) {
          inZonePrev = false;
          const away = blk.bull ? c[2] - top : bot - c[3];
          excursion = Math.max(excursion, away / blk.atrAtBirth);
          continue;
        }
        if (inZonePrev) continue; // still in the zone from the previous touch
        inZonePrev = true;
        touches += 1;

        const atr = trailingAvg(day, j, ATR_LOOKBACK, range) || blk.atrAtBirth;
        // fill: limit at the proximal edge; a gap through it fills at the open
        const entry = blk.bull ? Math.min(top, c[1]) : Math.max(bot, c[1]);
        const vwap = sessionVwapBefore(day, j);
        const prevClose = day[j - 1][4];
        const feats = {
          symbol,
          date,
          side: blk.side,
          zoneKind,
          touch: touches,
          barOfDay: j,
          minuteOfDay: 555 + j * 3,
          barsSinceBirth: j - blk.born,
          zonePct: ((top - bot) / entry) * 100,
          zoneAtr: (top - bot) / atr,
          str: blk.str,
          volRatio: blk.volRatio,
          fvg: blk.fvg,
          excursionAtr: excursion,
          // trend context from bars before the touch only
          withVwap: vwap === null ? null : blk.bull ? prevClose > vwap : prevClose < vwap,
          dayMovePct: ((prevClose - open0) / open0) * 100 * (blk.bull ? 1 : -1),
        };
        for (const stopKind of stops) {
          const stop = blk.bull
            ? stopKind === 'atr50'
              ? bot - 0.5 * atr
              : bot - 0.25 * Math.max(top - bot, entry * 0.0015)
            : stopKind === 'atr50'
              ? top + 0.5 * atr
              : top + 0.25 * Math.max(top - bot, entry * 0.0015);
          if (blk.bull ? !(entry > stop) : !(entry < stop)) continue;
          const sim = simulate(day, j, blk.bull, entry, stop);
          // control: same side and risk %, entered at the open of a random later bar of the same session
          const cj = Math.min(n - 2, blk.born + 1 + Math.floor(rng() * Math.max(1, n - blk.born - 2)));
          const cEntry = day[cj][1];
          const riskFrac = Math.abs(entry - stop) / entry;
          const cStop = blk.bull ? cEntry * (1 - riskFrac) : cEntry * (1 + riskFrac);
          const control = simulate(day, cj, blk.bull, cEntry, cStop);
          events.push({ ...feats, stopKind, riskPct: riskFrac * 100, ...sim, control: { exp: control.exp, eodR: control.eodR } });
        }
        // a close beyond the far edge kills the block: no further touches
        const closeBeyond = blk.bull ? c[4] < bot : c[4] > top;
        if (closeBeyond) {
          rec.deadAt = j;
          break;
        }
        excursion = 0;
      }
    }
  }
  return events;
}

/* ---------------- aggregation ---------------- */

function mean(a) {
  const v = a.filter(x => Number.isFinite(x));
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}
function median(a) {
  const v = a.filter(x => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * @param {number} costPct round-trip cost (brokerage + STT + exchange fees + slippage) as % of
 *   price, charged on every trade and converted to R with that trade's risk %.
 */
function summarizeEvents(evs, target = 1.5, costPct = 0.05) {
  const n = evs.length;
  if (!n) return { n: 0 };
  const pct = f => (100 * evs.filter(f).length) / n;
  return {
    n,
    tFirstPct: pct(e => e.firstHit[target] === 'T'),
    sFirstPct: pct(e => e.firstHit[target] === 'S'),
    expR: mean(evs.map(e => e.exp[target])),
    netR: mean(evs.map(e => e.exp[target] - costPct / e.riskPct)),
    // the same trades in % of price, after costs (comparable across risk sizes)
    netPct: mean(evs.map(e => e.exp[target] * e.riskPct - costPct)),
    ctrlExpR: mean(evs.map(e => e.control.exp[target])),
    ret30R: mean(evs.map(e => e.ret30R)),
    eodR: mean(evs.map(e => e.eodR)),
    mfeR: median(evs.map(e => e.mfeR)),
    maeR: median(evs.map(e => e.maeR)),
    riskPct: median(evs.map(e => e.riskPct)),
  };
}

module.exports = {
  HORIZON_BARS,
  findBlocksCausal,
  simulate,
  backtestDay,
  summarizeEvents,
  mean,
  median,
};
