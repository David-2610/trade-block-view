'use strict';

/**
 * Week-by-week edge of each live order-block rule, from backtest events (src/engine/ob-backtest.js).
 *
 * For every rule the live ranking applies (OB_RULES in src/engine/orderblocks.js), trades are split
 * into those that MET the rule and those that BROKE it, and each week gets a win rate and an
 * expectancy for both. A rule is earning its place while the "met" side keeps beating the "broken"
 * side; when the gap closes or flips in recent weeks, the rule has stopped working.
 *
 * Trades are the live setup only: wick-to-wick zone, stop 0.5 × ATR beyond it, first retest,
 * target 1.5R ("target, else stop, else exit at the close"). Win = target before stop.
 */

const { OB_RULES } = require('./orderblocks');

const TARGET = 1.5;
const RECENT_WEEKS = 4;
const MIN_N = 30; // fewer trades than this in a week/side: drawn, but too few to trust

const minuteLabel = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Each rule: met(e) → true / false, or null when the trade can't be judged on it. */
const RULES = [
  {
    id: 'zoneIdeal',
    label: `Zone ${OB_RULES.idealZoneAtr[0]}–${OB_RULES.idealZoneAtr[1]} ATR wide`,
    met: e => (Number.isFinite(e.zoneAtr) ? e.zoneAtr >= OB_RULES.idealZoneAtr[0] && e.zoneAtr < OB_RULES.idealZoneAtr[1] : null),
  },
  {
    id: 'zoneMax',
    label: `Zone under ${OB_RULES.maxZoneAtr} ATR (hard filter)`,
    met: e => (Number.isFinite(e.zoneAtr) ? e.zoneAtr < OB_RULES.maxZoneAtr : null),
  },
  {
    id: 'fresh',
    label: `Retest within ${OB_RULES.staleBars} bars of the block`,
    met: e => (Number.isFinite(e.barsSinceBirth) ? e.barsSinceBirth < OB_RULES.staleBars : null),
  },
  {
    id: 'impulse',
    label: `Impulse under ${OB_RULES.strongImpulse}× range`,
    met: e => (Number.isFinite(e.str) ? e.str < OB_RULES.strongImpulse : null),
  },
  {
    id: 'vwap',
    label: 'Trade with VWAP',
    met: e => (e.withVwap === null || e.withVwap === undefined ? null : Boolean(e.withVwap)),
  },
  {
    id: 'early',
    label: `Retest before ${minuteLabel(OB_RULES.lateMinuteIST)}`,
    met: e => (Number.isFinite(e.minuteOfDay) ? e.minuteOfDay < OB_RULES.lateMinuteIST : null),
  },
];

/** Monday (YYYY-MM-DD) of the week containing an ISO date. */
function weekOf(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - back * 86400000).toISOString().slice(0, 10);
}

/** The live setup: wick zone, 0.5 ATR stop, first touch. */
function liveSetup(events) {
  return events.filter(e => e.zoneKind === 'wick' && e.stopKind === 'atr50' && e.touch === 1);
}

function stats(evs, costPct) {
  const n = evs.length;
  if (!n) return { n: 0, winPct: null, expR: null, netR: null, sdR: null };
  let win = 0;
  let exp = 0;
  let net = 0;
  let net2 = 0;
  for (const e of evs) {
    if (e.firstHit[TARGET] === 'T') win++;
    exp += e.exp[TARGET];
    const r = e.exp[TARGET] - costPct / e.riskPct;
    net += r;
    net2 += r * r;
  }
  const r3 = v => Number(v.toFixed(3));
  const mean = net / n;
  const sd = n > 1 ? Math.sqrt(Math.max(0, (net2 - n * mean * mean) / (n - 1))) : null;
  return { n, winPct: Number(((100 * win) / n).toFixed(1)), expR: r3(exp / n), netR: r3(mean), sdR: sd === null ? null : r3(sd) };
}

/** met − broken net R, and its standard error (how far apart two samples this size land by chance). */
function gapOf(s) {
  if (!(s.met.n > 1 && s.broken.n > 1)) return { gap: null, se: null };
  const se = Math.sqrt(s.met.sdR ** 2 / s.met.n + s.broken.sdR ** 2 / s.broken.n);
  return { gap: Number((s.met.netR - s.broken.netR).toFixed(3)), se: Number(se.toFixed(3)) };
}

/**
 * Verdict from the met − broken gap in net R over the last few weeks, in standard errors (z), and
 * the gap over the whole window. "Clearly" is 2 standard errors: at 1, each of the six rules would
 * read as failing by chance about one check in six.
 *   holding:   met clearly beats broken now (z ≥ 2)
 *   fading:    it did over the window, now broken clearly beats it (z ≤ −2): the rule stopped working
 *   weakening: it did over the window, now it trails, but not yet clearly (−2 < z ≤ −1)
 *   no-edge:   broken clearly beats met now, and over the window too
 *   unclear:   within noise
 *   thin:      too few trades in the last weeks to say
 */
const Z_CLEAR = 2;
const Z_WARN = 1;
function verdict(all, recent) {
  if (!(recent.met.n >= MIN_N && recent.broken.n >= MIN_N)) return 'thin';
  const now = gapOf(recent);
  const whole = gapOf(all);
  if (!(now.se > 0)) return 'unclear';
  const z = now.gap / now.se;
  if (z >= Z_CLEAR) return 'holding';
  if (z <= -Z_CLEAR) return whole.gap > 0 ? 'fading' : 'no-edge';
  if (z <= -Z_WARN && whole.gap > 0) return 'weakening';
  return 'unclear';
}

/**
 * @param {Array} events backtest events (any variants; the live setup is picked here)
 * @returns {{ weeks: string[], overall: object[], rules: object[], trades: number }}
 */
function ruleTrend(events, { costPct = 0.05 } = {}) {
  const trades = liveSetup(events);
  const weeks = [...new Set(trades.map(e => weekOf(e.date)))].sort();
  const byWeek = new Map(weeks.map(w => [w, []]));
  for (const e of trades) byWeek.get(weekOf(e.date)).push(e);
  const recentWeeks = new Set(weeks.slice(-RECENT_WEEKS));
  const recentTrades = trades.filter(e => recentWeeks.has(weekOf(e.date)));

  const split = (evs, rule) => {
    const met = [];
    const broken = [];
    for (const e of evs) {
      const m = rule.met(e);
      if (m === true) met.push(e);
      else if (m === false) broken.push(e);
    }
    return { met, broken };
  };

  const rules = RULES.map(rule => {
    const all = split(trades, rule);
    const rec = split(recentTrades, rule);
    const summary = {
      all: { met: stats(all.met, costPct), broken: stats(all.broken, costPct) },
      recent: { met: stats(rec.met, costPct), broken: stats(rec.broken, costPct) },
    };
    Object.assign(summary.all, gapOf(summary.all));
    Object.assign(summary.recent, gapOf(summary.recent));
    return {
      id: rule.id,
      label: rule.label,
      ...summary,
      verdict: verdict(summary.all, summary.recent),
      weekly: weeks.map(w => {
        const s = split(byWeek.get(w), rule);
        return { week: w, met: stats(s.met, costPct), broken: stats(s.broken, costPct) };
      }),
    };
  });

  return {
    target: TARGET,
    costPct,
    minN: MIN_N,
    recentWeeks: RECENT_WEEKS,
    trades: trades.length,
    weeks,
    overall: weeks.map(w => ({ week: w, ...stats(byWeek.get(w), costPct) })),
    rules,
  };
}

module.exports = { RULES, TARGET, MIN_N, RECENT_WEEKS, weekOf, liveSetup, gapOf, verdict, ruleTrend };
