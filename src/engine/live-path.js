'use strict';

const { toCandleTuple } = require('./orderblocks');
const { NSE_HOLIDAYS } = require('../market/hours');

const IST_MS = 5.5 * 3600 * 1000;
const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;

const istDay = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istMinute = ms => {
  const d = new Date(ms + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const isTradingDate = day => {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && !NSE_HOLIDAYS.has(day);
};

/**
 * The session the dashboard should show at `ms`: today once 09:15 has passed on a trading day,
 * otherwise the last trading day before it (evenings, nights, weekends, holidays, pre-open).
 */
function sessionDay(ms = Date.now()) {
  let day = istDay(ms);
  if (isTradingDate(day) && istMinute(ms) >= OPEN_MIN) return day;
  for (let i = 0; i < 15; i++) {
    day = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    if (isTradingDate(day)) return day;
  }
  return day;
}
/** true while that session is trading (09:15–15:30 IST on its own day) */
function sessionLive(ms = Date.now()) {
  const m = istMinute(ms);
  return sessionDay(ms) === istDay(ms) && m >= OPEN_MIN && m < CLOSE_MIN;
}
/** the session's 15:30 IST, in ms */
const sessionCloseMs = day => Date.parse(`${day}T15:30:00+05:30`);

/**
 * One intraday tape per symbol for the current session (see sessionDay), built from live ticks and
 * backfilled / refreshed from Upstox candles. Keyed by session slot (09:15 + slot × iv minutes), so a
 * backfilled bar and live ticks for the same slot merge instead of duplicating. A new session starts
 * empty; after the close the last session stays until the next one opens.
 */
class LivePathTracker {
  constructor({ intervalMin = 1 } = {}) {
    this.iv = intervalMin;
    this.bySymbol = new Map(); // sym -> { day, seeded, seededAt, lastVtt, bars: Map(slot -> [o, h, l, c, v]) }
  }

  _slot(ms) {
    const m = istMinute(ms);
    if (m < OPEN_MIN || m >= CLOSE_MIN) return -1;
    return Math.floor((m - OPEN_MIN) / this.iv);
  }

  _state(sym, day) {
    let st = this.bySymbol.get(sym);
    if (!st || st.day !== day) {
      st = { day, seeded: false, seededAt: 0, bars: new Map() };
      this.bySymbol.set(sym, st);
    }
    return st;
  }

  /** Backfill / refresh from intraday candles (Upstox objects or tuples) of the current session. */
  seed(sym, candles, nowMs = Date.now()) {
    const day = sessionDay(nowMs);
    const st = this._state(sym, day);
    for (const raw of candles || []) {
      const c = toCandleTuple(raw);
      if (!c || !Number.isFinite(c[4])) continue;
      const ms = c[0] * 1000;
      if (istDay(ms) !== day) continue;
      const slot = this._slot(ms);
      if (slot < 0) continue;
      const live = st.bars.get(slot);
      // a slot already built from live ticks keeps its live close and widens its range
      if (live) st.bars.set(slot, [c[1], Math.max(c[2], live[1]), Math.min(c[3], live[2]), live[3], Math.max(c[5] || 0, live[4])]);
      else st.bars.set(slot, [c[1], c[2], c[3], c[4], c[5] || 0]);
    }
    st.seeded = true;
    st.seededAt = nowMs;
    this.dirty = true;
  }

  isSeeded(sym, nowMs = Date.now()) {
    const st = this.bySymbol.get(sym);
    return Boolean(st && st.day === sessionDay(nowMs) && st.seeded);
  }

  /**
   * Whether a symbol should be fetched from Upstox now: never fetched this session; or, while the
   * session trades, not refreshed for `refreshMs` (live ticks arrive with gaps); or, after the close,
   * not refreshed since the close (so the finished session is complete).
   */
  needsRefresh(sym, nowMs = Date.now(), refreshMs = 15 * 60000) {
    const st = this.bySymbol.get(sym);
    const day = sessionDay(nowMs);
    if (!st || st.day !== day || !st.seeded) return true;
    if (sessionLive(nowMs)) return nowMs - (st.seededAt || 0) >= refreshMs;
    return (st.seededAt || 0) < sessionCloseMs(day);
  }

  /**
   * One live trade price. `vtt` (the feed's cumulative day volume), when given, adds the volume
   * traded since the previous tick to the bar, so tick-built bars are not volume-less.
   */
  tick(sym, ltp, nowMs = Date.now(), vtt = null) {
    const p = Number(ltp);
    if (!sym || !(p > 0)) return;
    const slot = this._slot(nowMs);
    if (slot < 0 || sessionDay(nowMs) !== istDay(nowMs)) return;
    const st = this._state(sym, istDay(nowMs));
    const cum = Number(vtt);
    let dv = 0;
    if (Number.isFinite(cum) && cum > 0) {
      if (Number.isFinite(st.lastVtt) && cum >= st.lastVtt) dv = cum - st.lastVtt;
      st.lastVtt = cum;
    }
    const b = st.bars.get(slot);
    if (!b) st.bars.set(slot, [p, p, p, p, dv]);
    else {
      b[1] = Math.max(b[1], p);
      b[2] = Math.min(b[2], p);
      b[3] = p;
      b[4] += dv;
    }
    this.dirty = true;
  }

  /** The session's state, for saving to disk (restarts then need no re-fetch). */
  toJSON(nowMs = Date.now()) {
    const day = sessionDay(nowMs);
    const symbols = {};
    for (const [sym, st] of this.bySymbol) {
      if (st.day !== day) continue;
      symbols[sym] = { seeded: st.seeded, seededAt: st.seededAt || 0, lastVtt: st.lastVtt ?? null, bars: [...st.bars.entries()].map(([slot, b]) => [slot, ...b]) };
    }
    return { day, iv: this.iv, symbols };
  }

  /** Restores a saved state; ignored unless it is the current session's and uses the same interval. */
  restore(saved, nowMs = Date.now()) {
    if (!saved || saved.day !== sessionDay(nowMs) || saved.iv !== this.iv || !saved.symbols) return 0;
    let n = 0;
    for (const [sym, s] of Object.entries(saved.symbols)) {
      const st = this._state(sym, saved.day);
      for (const [slot, ...b] of s.bars || []) if (!st.bars.has(slot)) st.bars.set(slot, b);
      st.seeded = st.seeded || Boolean(s.seeded);
      st.seededAt = Math.max(st.seededAt || 0, Number(s.seededAt) || 0);
      if (Number.isFinite(s.lastVtt)) st.lastVtt = s.lastVtt;
      n++;
    }
    return n;
  }

  /**
   * The session's candles as tuples [tSec, o, h, l, c, v], oldest first ([] if none), at `iv`
   * minutes — a multiple of the tracker's own interval, aggregated from it (open of the first,
   * high/low over all, close of the last, volume summed). One 1-minute tape therefore feeds the
   * 3-minute lanes and the 5-minute charts, so the two always agree.
   *
   * Buckets are contiguous from the first to the last one with data: a bucket with no trades (live
   * ticks can arrive with gaps) repeats the previous close with zero volume, so every consumer can
   * place candle i at 09:15 + i × iv without drifting in time.
   */
  candles(sym, nowMs = Date.now(), iv = this.iv) {
    const day = sessionDay(nowMs);
    const st = this.bySymbol.get(sym);
    if (!st || st.day !== day || !st.bars.size) return [];
    const step = Math.max(1, Math.round(iv / this.iv));
    const base = Date.parse(`${day}T09:15:00+05:30`);
    const agg = new Map();
    for (const [slot, b] of [...st.bars.entries()].sort((a, c) => a[0] - c[0])) {
      const k = Math.floor(slot / step);
      const a = agg.get(k);
      if (!a) agg.set(k, [b[0], b[1], b[2], b[3], b[4]]);
      else {
        a[1] = Math.max(a[1], b[1]);
        a[2] = Math.min(a[2], b[2]);
        a[3] = b[3];
        a[4] += b[4];
      }
    }
    const keys = [...agg.keys()];
    const k0 = Math.min(...keys), k1 = Math.max(...keys);
    const out = [];
    let prev = null;
    for (let k = k0; k <= k1; k++) {
      const b = agg.get(k) || [prev[3], prev[3], prev[3], prev[3], 0];
      out.push([Math.floor((base + k * step * this.iv * 60000) / 1000), ...b]);
      prev = b;
    }
    return out;
  }
}

module.exports = { LivePathTracker, istDay, sessionDay, sessionLive, sessionCloseMs };
