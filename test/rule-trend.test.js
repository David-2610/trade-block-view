'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { weekOf, liveSetup, ruleTrend, verdict, MIN_N } = require('../src/engine/rule-trend');

// one live-setup trade: `win` → target first (+1.5R), else stopped (−1R)
function trade(date, win, feats = {}) {
  return {
    date,
    zoneKind: 'wick',
    stopKind: 'atr50',
    touch: 1,
    riskPct: 0.5,
    firstHit: { 1: win ? 'T' : 'S', 1.5: win ? 'T' : 'S', 2: 'S' },
    exp: { 1: win ? 1 : -1, 1.5: win ? 1.5 : -1, 2: -1 },
    zoneAtr: 1,
    barsSinceBirth: 5,
    str: 3,
    withVwap: true,
    minuteOfDay: 600,
    ...feats,
  };
}

test('weekOf gives the Monday of the week', () => {
  assert.strictEqual(weekOf('2026-12-14'), '2026-12-14'); // Monday
  assert.strictEqual(weekOf('2026-12-18'), '2026-12-14'); // Friday
  assert.strictEqual(weekOf('2026-12-13'), '2026-12-07'); // Sunday belongs to the week before
});

test('only the live setup counts: wick zone, 0.5 ATR stop, first touch', () => {
  const evs = [trade('2026-12-14', true), trade('2026-12-14', true, { zoneKind: 'body' }), trade('2026-12-14', true, { stopKind: 'zone25' }), trade('2026-12-14', true, { touch: 2 })];
  assert.strictEqual(liveSetup(evs).length, 1);
});

test('splits each rule into met / broken per week, with win rate and net R', () => {
  const evs = [];
  // with VWAP: 3 of 4 win; against: 1 of 4 win, in one week
  for (let i = 0; i < 4; i++) evs.push(trade('2026-12-14', i < 3, { withVwap: true }));
  for (let i = 0; i < 4; i++) evs.push(trade('2026-12-15', i < 1, { withVwap: false }));
  const t = ruleTrend(evs, { costPct: 0 });
  assert.deepStrictEqual(t.weeks, ['2026-12-14']);
  const vwap = t.rules.find(r => r.id === 'vwap');
  assert.strictEqual(vwap.weekly[0].met.winPct, 75);
  assert.strictEqual(vwap.weekly[0].broken.winPct, 25);
  assert.strictEqual(vwap.all.met.netR, (3 * 1.5 - 1) / 4);
  assert.strictEqual(vwap.all.broken.netR, (1.5 - 3) / 4);
  assert.ok(vwap.all.gap > 0);
});

test('a trade that cannot be judged on a rule is left out of that rule only', () => {
  const t = ruleTrend([trade('2026-12-14', true, { withVwap: null })], { costPct: 0 });
  const vwap = t.rules.find(r => r.id === 'vwap');
  assert.strictEqual(vwap.all.met.n + vwap.all.broken.n, 0);
  assert.strictEqual(t.rules.find(r => r.id === 'early').all.met.n, 1);
});

test('verdicts weigh the gap against its noise', () => {
  const side = (netR, n = 400, sdR = 1) => ({ n, netR, sdR });
  const s = (m, b) => ({ met: m, broken: b });
  // se = sqrt(1/400 + 1/400) ≈ 0.071, so 2 se ≈ 0.14
  assert.strictEqual(verdict(s(side(0.3), side(0)), s(side(0.2), side(0))), 'holding');
  assert.strictEqual(verdict(s(side(0.3), side(0)), s(side(0.1), side(0))), 'unclear'); // 1.4 se: not clear
  assert.strictEqual(verdict(s(side(0.3), side(0)), s(side(0.02), side(0))), 'unclear');
  assert.strictEqual(verdict(s(side(0.3), side(0)), s(side(-0.1), side(0))), 'weakening'); // −1.4 se
  assert.strictEqual(verdict(s(side(0.3), side(0)), s(side(-0.2), side(0))), 'fading');
  assert.strictEqual(verdict(s(side(-0.1), side(0)), s(side(-0.1), side(0))), 'unclear'); // never had an edge, not clear now
  assert.strictEqual(verdict(s(side(-0.1), side(0)), s(side(-0.2), side(0))), 'no-edge');
  assert.strictEqual(verdict(s(side(0.3), side(0)), s(side(0.2, MIN_N - 1), side(0))), 'thin');
});

test('the after-close refresh only runs once a session has closed and its data is missing', () => {
  const { TradeBlockViewService } = require('../src/service/flow-service');
  const run = TradeBlockViewService.prototype.maybeRefreshRuleTrend;
  const ist = (d, h, m) => Date.parse(`${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`);
  const svc = (trendTo, extra = {}) => ({
    upstox: { isConnected: () => true },
    getObRuleTrend: () => (trendTo ? { to: trendTo } : null),
    ruleTrendRunAt: 0,
    ruleTrendRunning: false,
    ...extra,
  });
  // Monday 14 Dec 2026
  assert.strictEqual(run.call(svc('2026-12-11'), ist('2026-12-14', 13, 0)), false, 'market open');
  assert.strictEqual(run.call(svc('2026-12-11'), ist('2026-12-14', 15, 40)), false, 'before Upstox has the day');
  assert.strictEqual(run.call(svc('2026-12-14'), ist('2026-12-14', 18, 0)), false, 'already current');
  assert.strictEqual(run.call(svc('2026-12-11', { ruleTrendRunning: true }), ist('2026-12-14', 18, 0)), false, 'already running');
  assert.strictEqual(run.call(svc('2026-12-11', { ruleTrendRunAt: ist('2026-12-14', 17, 0) }), ist('2026-12-14', 18, 0)), false, 'tried within 2 h');
  assert.strictEqual(run.call(svc('2026-12-11', { upstox: { isConnected: () => false } }), ist('2026-12-14', 18, 0)), false, 'no Upstox');
  assert.strictEqual(run.call(svc('2026-12-11', { dryRun: true }), ist('2026-12-14', 18, 0)), false, 'dryRun');
});
