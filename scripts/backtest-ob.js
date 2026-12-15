#!/usr/bin/env node
'use strict';

/**
 * Order-block retest backtest on Upstox 3-minute history (the timeframe live detection uses).
 *
 *   node --env-file-if-exists=.env scripts/backtest-ob.js [--days 90] [--symbols A,B] [--offline] [--json out.json] [--trend [out.json]] [--quiet]
 *
 * Candles are cached per symbol in data/backtest-cache/3m/ (git-ignored), so a rerun with
 * --offline needs no network; an online rerun only fetches the days after the cache ends.
 * Upstox's historical endpoint has no bars for the current day (even after the close), so once
 * today's session has closed its bars come from the intraday endpoint.
 * --trend writes the week-by-week edge of each live order-block rule (src/engine/rule-trend.js)
 * to data/ob-rule-trend.json, which the /edge page charts. The universe defaults to the 218 F&O stocks from the running
 * dashboard (http://127.0.0.1:4600), else the symbols already cached.
 *
 * Read-only: it fetches market data and prints statistics. It never places or simulates orders
 * against a broker.
 */

const fs = require('fs');
const path = require('path');
const { UpstoxClient } = require('../src/upstox/client');
const { backtestDay, summarizeEvents, mean } = require('../src/engine/ob-backtest');
const { ruleTrend } = require('../src/engine/rule-trend');
const { sessionDay } = require('../src/engine/live-path');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'backtest-cache', '3m');
const TREND_FILE = path.join(ROOT, 'data', 'ob-rule-trend.json');
const IST_MS = 5.5 * 3600 * 1000;

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const istDate = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istMinute = ms => {
  const t = new Date(ms + IST_MS);
  return t.getUTCHours() * 60 + t.getUTCMinutes();
};
const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;
const SETTLED_MIN = 15 * 60 + 35; // the session's last 3-minute bar is final by then
const FULL_DAY_MIN = 15 * 60; // a day whose last bar is earlier was saved (or traded) only in part

/** The last NSE session that had closed by `ms` (today after 15:35 IST); weekends and holidays skipped. */
function lastClosedSession(ms) {
  const day = sessionDay(ms);
  if (day === istDate(ms) && istMinute(ms) < SETTLED_MIN) return sessionDay(Date.parse(`${day}T09:00:00+05:30`));
  return day;
}

/** The last IST day `candles` ([sec, o, h, l, c, v], oldest first) hold in full, or '' */
function lastFullDay(candles) {
  let partial = '';
  for (let i = candles.length - 1; i >= 0; i--) {
    const ms = candles[i][0] * 1000;
    const m = istMinute(ms);
    if (m < OPEN_MIN || m >= CLOSE_MIN) continue;
    const day = istDate(ms);
    if (day === partial) continue;
    if (m >= FULL_DAY_MIN) return day;
    partial = day;
  }
  return '';
}

/**
 * The last session a cache file holds: its last full day of bars, never past the `to` it was saved
 * with. Caches saved before this check claimed the current day without its bars (see the header).
 */
function cacheCoveredTo(cached) {
  const last = lastFullDay(cached.candles || []);
  return cached.to && cached.to < last ? cached.to : last;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function universe() {
  const list = arg('symbols');
  if (typeof list === 'string') return list.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  try {
    const res = await fetch('http://127.0.0.1:4600/api/ob/live/snapshot?sector=ALL&side=ALL&sort=MAX_GAINS');
    const j = await res.json();
    if (Array.isArray(j.stocks) && j.stocks.length) return j.stocks.map(s => s.s);
  } catch {
    // dashboard not running
  }
  if (fs.existsSync(CACHE_DIR)) return fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
  throw new Error('No symbol universe: start the dashboard, pass --symbols, or populate the cache first.');
}

async function fetchSymbol(broker, sym, fromMs, toMs, { cacheDir = CACHE_DIR, offline = Boolean(arg('offline')), pause = sleep } = {}) {
  const file = path.join(cacheDir, `${sym}.json`);
  let cached = null;
  try {
    cached = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // no cache yet, or an unreadable one: fetch the whole window
  }
  const want = lastClosedSession(toMs);
  const coveredTo = cached ? cacheCoveredTo(cached) : '';
  const startCovered = Boolean(coveredTo && cached.from <= istDate(fromMs));
  if (startCovered && coveredTo >= want) return cached.candles;
  if (offline) return cached ? cached.candles : null;
  const key = broker.getInstrumentKey(sym);
  if (!key) return null;
  // the cache already covers the start: fetch only from its last full day (refetched, in case it
  // was saved mid-session) to today, and merge
  const incremental = startCovered;
  if (incremental) fromMs = Date.parse(`${coveredTo}T00:00:00+05:30`);
  const gapMs = incremental ? 250 : 120;
  const retry = async request => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request();
      } catch (err) {
        if (attempt >= 3 || err.status === 401) throw err;
        await pause(1500 * (attempt + 1));
      }
    }
  };
  const all = [];
  // minute candles: at most ~1 month per request
  for (let end = toMs; end > fromMs; end -= 28 * 86400000) {
    const start = Math.max(fromMs, end - 27 * 86400000);
    const c = await retry(async () => {
      const json = await broker.apiRequest(`/v3/historical-candle/${encodeURIComponent(key)}/minutes/3/${istDate(end)}/${istDate(start)}`);
      return broker.normalizeRawCandles(json?.data?.candles) || [];
    });
    all.push(...c);
    await pause(gapMs);
  }
  // Upstox's historical endpoint never has the current day: take a closed session's bars from the
  // intraday endpoint
  if (want === istDate(toMs)) {
    const json = await retry(() => broker.apiRequest(`/v3/historical-candle/intraday/${encodeURIComponent(key)}/minutes/3`));
    all.push(...(broker.normalizeRawCandles(json?.data?.candles) || []));
    await pause(gapMs);
  }
  // newest copy of each bar wins (a bar saved mid-session is replaced by the finished one)
  const byTs = new Map();
  if (incremental) for (const c of cached.candles) byTs.set(c[0], c);
  for (const c of all) byTs.set(Math.floor(c.ts / 1000), [Math.floor(c.ts / 1000), c.o, c.h, c.l, c.c, c.v]);
  const candles = [...byTs.values()].sort((a, b) => a[0] - b[0]);
  const from = incremental ? cached.from : istDate(fromMs);
  // `to` is the last session held in full that had CLOSED when saved, so neither a mid-session
  // save nor a day the API left out passes for a complete day
  const last = lastFullDay(candles);
  // written whole or not at all: a run killed mid-write must not leave a truncated cache
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ symbol: sym, from, to: last < want ? last : want, candles }));
  fs.renameSync(`${file}.tmp`, file);
  return candles;
}

function splitDays(candles) {
  const days = new Map();
  for (const c of candles) {
    const d = istDate(c[0] * 1000);
    const m = new Date(c[0] * 1000 + IST_MS);
    const mod = m.getUTCHours() * 60 + m.getUTCMinutes();
    if (mod < 555 || mod >= 930) continue; // regular session only
    if (!days.has(d)) days.set(d, []);
    days.get(d).push(c);
  }
  // only complete-ish sessions that start at 09:15
  return [...days.entries()].filter(([, bars]) => bars.length >= 100 && new Date(bars[0][0] * 1000 + IST_MS).getUTCHours() * 60 + new Date(bars[0][0] * 1000 + IST_MS).getUTCMinutes() === 555);
}

// deterministic RNG for the random-entry control
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------------- report ---------------- */

const f2 = v => (v === null || v === undefined ? '   —' : (v >= 0 ? '+' : '') + v.toFixed(2));
const f0 = v => (v === null || v === undefined ? ' —' : v.toFixed(0).padStart(3));

const COST = Number(arg('cost', 0.05));

function row(label, evs, halves) {
  const s = summarizeEvents(evs, 1.5, COST);
  if (!s.n) return `${label.padEnd(30)} n    0`;
  const h = halves.map(H => summarizeEvents(evs.filter(H), 1.5, COST).expR);
  return (
    `${label.padEnd(30)} n${String(s.n).padStart(6)}  T-first ${f0(s.tFirstPct)}%  S-first ${f0(s.sFirstPct)}%` +
    `  exp ${f2(s.expR)}R ctrl ${f2(s.ctrlExpR)}  net ${f2(s.netR)}R ${f2(s.netPct)}%` +
    `  30m ${f2(s.ret30R)}R  mfe ${f2(s.mfeR)}  risk ${s.riskPct?.toFixed(2)}%  | halves ${h.map(f2).join(' / ')}`
  );
}

function bucket(v, edges, fmt = x => x) {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  for (let i = 0; i < edges.length; i++) if (v < edges[i]) return `${i} <${fmt(edges[i])}`;
  return `${edges.length} ≥${fmt(edges[edges.length - 1])}`;
}

function table(title, evs, keyFn, halves) {
  console.log(`\n## ${title}`);
  const g = new Map();
  for (const e of evs) {
    const k = keyFn(e);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(e);
  }
  [...g.keys()].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })).forEach(k => console.log(row(String(k), g.get(k), halves)));
}

async function main() {
  const days = Number(arg('days', 90));
  const toMs = Date.now();
  const fromMs = toMs - days * 86400000;
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // the window's sessions; today's only once it has closed (a part session would cut trades short)
  const firstDay = istDate(fromMs);
  const lastDay = lastClosedSession(toMs);

  const symbols = await universe();
  // a request that stalls (seen right after the close) fails and is retried, rather than hanging
  // the run until the dashboard's 15-minute limit kills it
  const up = new UpstoxClient({ requestTimeoutMs: 30000 });
  if (!arg('offline')) {
    if (!up.isConnected()) {
      throw new Error('Upstox is not connected (no token). Use --offline with a populated cache.');
    }
    await up.ensureInstruments();
  }

  const events = [];
  let sessions = 0;
  let done = 0;
  const failed = [];
  const rng = mulberry32(42);
  const queue = symbols.slice();
  const work = async () => {
    while (queue.length) {
      const sym = queue.shift();
      let candles = null;
      try {
        candles = await fetchSymbol(up, sym, fromMs, toMs);
      } catch (err) {
        if (err.status === 401) throw err;
        failed.push(`${sym}: ${err.message}`);
        process.stderr.write(`\n${sym}: ${err.message}`);
        // the days already cached still count; the missing ones are fetched on the next run
        candles = await fetchSymbol(up, sym, fromMs, toMs, { offline: true });
      }
      done += 1;
      if (!arg('quiet')) process.stderr.write(`\r${done}/${symbols.length} symbols`);
      if (!candles) continue;
      for (const [date, bars] of splitDays(candles)) {
        if (date < firstDay || date > lastDay) continue;
        sessions += 1;
        events.push(...backtestDay(bars, { symbol: sym, date, rng }));
      }
    }
  };
  await Promise.all(Array.from({ length: arg('offline') ? 1 : 2 }, work));
  process.stderr.write('\n');
  if (failed.length) {
    const note = `${failed.length}/${symbols.length} symbols could not be refreshed (first: ${failed[0]})`;
    // more than a few missing would skew the trend and mark the day done: fail, so it is retried
    if (failed.length > symbols.length * 0.1) throw new Error(`${note}; nothing written`);
    process.stderr.write(`${note}\n`);
  }

  const dates = [...new Set(events.map(e => e.date))].sort();
  const mid = dates[Math.floor(dates.length / 2)];
  const halves = [e => e.date < mid, e => e.date >= mid];
  console.log(`# Order-block retest backtest — 3-minute candles`);
  console.log(`symbols ${symbols.length} · sessions ${sessions} · ${dates[0]} → ${dates[dates.length - 1]} · halves split at ${mid}`);
  console.log(`exp = average R of "limit at zone edge, target 1.5R, else stop, else exit at close"; ctrl = same side & risk entered at a random later bar`);
  console.log(`net = exp after ${COST}% round-trip cost (in R and in % of price); halves = exp in the earlier / later half of the dates`);

  // the baseline is what the live code does: wick-to-wick zone, stop 0.25 × zone beyond it
  const base = events.filter(e => e.zoneKind === 'wick' && e.stopKind === 'zone25');
  table('Zone × stop variant (all touches)', events, e => `${e.zoneKind} / ${e.stopKind}`, halves);
  const t1 = base.filter(e => e.touch === 1);
  table('Touch number (baseline)', base, e => `touch ${e.touch}`, halves);
  table('Side (baseline, 1st touch)', t1, e => e.side, halves);
  table('Zone width % of price (1st touch)', t1, e => bucket(e.zonePct, [0.15, 0.25, 0.4, 0.6, 1]), halves);
  table('Zone width in ATR (1st touch)', t1, e => bucket(e.zoneAtr, [0.5, 1, 1.5, 2.5]), halves);
  table('Impulse strength str (1st touch)', t1, e => bucket(e.str, [2.5, 3.5, 5, 8]), halves);
  table('Impulse volume vs avg (1st touch)', t1, e => bucket(e.volRatio, [1, 1.5, 2.5, 4]), halves);
  table('Fair-value gap in impulse (1st touch)', t1, e => (e.fvg ? 'FVG' : 'no FVG'), halves);
  table('Excursion before retest, ATR (1st touch)', t1, e => bucket(e.excursionAtr, [1, 2, 4, 8]), halves);
  table('Bars from birth to retest (1st touch)', t1, e => bucket(e.barsSinceBirth, [3, 10, 30, 60]), halves);
  table('Time of retest IST (1st touch)', t1, e => bucket(e.minuteOfDay, [600, 690, 810, 870], m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`), halves);
  table('Price vs session VWAP at retest (1st touch)', t1, e => (e.withVwap === null ? 'n/a' : e.withVwap ? 'with VWAP' : 'against VWAP'), halves);
  table('Day move in trade direction % (1st touch)', t1, e => bucket(e.dayMovePct, [-1, 0, 1, 2]), halves);

  const trendOut = arg('trend');
  if (trendOut) {
    const file = typeof trendOut === 'string' ? trendOut : TREND_FILE;
    const trend = ruleTrend(events, { costPct: COST });
    const doc = { generatedAt: Date.now(), symbols: symbols.length, sessions, from: dates[0], to: dates[dates.length - 1], ...trend };
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(doc));
    fs.renameSync(`${file}.tmp`, file);
    console.log(`\nrule trend (${trend.weeks.length} weeks, ${trend.trades} live-setup trades) written to ${file}`);
    for (const r of trend.rules) {
      const g = x => (x.gap === null ? '   —' : `${f2(x.gap)}R ±${x.se.toFixed(2)}`);
      console.log(`  ${r.label.padEnd(36)} ${r.verdict.padEnd(8)} gap all ${g(r.all)}  last ${trend.recentWeeks}w ${g(r.recent)}`);
    }
  }

  const out = arg('json');
  if (typeof out === 'string') {
    fs.writeFileSync(out, JSON.stringify({ symbols: symbols.length, sessions, dates: [dates[0], dates[dates.length - 1]], events }));
    console.log(`\nevents written to ${out}`);
  }
  console.log(`\nbaseline 1st-touch exp ${f2(mean(t1.map(e => e.exp[1.5])))}R over ${t1.length} trades`);
}

if (require.main === module) {
  main().catch(err => {
    console.error(`\n${err.message}`);
    process.exit(1);
  });
}

module.exports = { lastClosedSession, lastFullDay, cacheCoveredTo, fetchSymbol };
