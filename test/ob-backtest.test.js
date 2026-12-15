'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findBlocksCausal, simulate, backtestDay } = require('../src/engine/ob-backtest');

// flat tape around 100 (range 0.2), a down candle at bar 20, a 2-bar impulse up, a rally, a retest
function sampleDay() {
  const d = [];
  let t = 1795000000;
  const bar = (o, h, l, c, v = 1000) => d.push([(t += 180), o, h, l, c, v]);
  for (let i = 0; i < 20; i++) bar(100, 100.1, 99.9, 100 + (i % 2 ? 0.05 : -0.05));
  bar(100, 100.05, 99.7, 99.75, 1500);       // 20: OB candle (down), zone 99.70–100.05
  bar(99.8, 100.4, 99.8, 100.35, 3000);      // 21: impulse — already breaks the prior high by ≥ 1.8 × avg range
  bar(100.35, 100.9, 100.3, 100.85, 3000);   // 22: impulse continues
  for (let i = 0; i < 5; i++) bar(100.9, 101.1, 100.8, 101);
  bar(100.6, 100.6, 99.95, 100.1);           // 28: retest into the zone
  for (let i = 0; i < 20; i++) bar(100.2 + i * 0.05, 100.35 + i * 0.05, 100.15 + i * 0.05, 100.3 + i * 0.05);
  return d;
}

test('ob-backtest: a block is born on the first bar its impulse rule is met, from closed bars only', () => {
  const day = sampleDay();
  const blk = findBlocksCausal(day).find(b => b.bull && b.i === 20);
  assert.ok(blk, 'bullish block at bar 20');
  assert.equal(blk.born, 21);
  assert.equal(blk.wickTop, 100.05);
  assert.equal(blk.wickBot, 99.7);
  // causality: whatever prints after birth cannot change the block
  const later = sampleDay().map((c, i) => (i > 21 ? [c[0], 50, 50, 50, 50, 1] : c));
  const again = findBlocksCausal(later).find(b => b.bull && b.i === 20);
  assert.deepEqual({ ...again }, { ...blk });
});

test('ob-backtest: a bar spanning stop and target counts the stop; the fill bar can only stop', () => {
  // long from 100, stop 99 (R = 1), target 1.5R = 101.5
  const t = 1795000000;
  const day = [
    [t, 100.5, 100.6, 100, 100.2, 1],      // fill bar
    [t + 180, 100.2, 101.6, 98.9, 100, 1], // both 101.5 and 99 trade: stop first
  ];
  const r = simulate(day, 0, true, 100, 99);
  assert.equal(r.firstHit[1.5], 'S');
  assert.equal(r.exp[1.5], -1);

  const fill = [[t, 100.5, 102, 98.5, 100.2, 1]]; // fill bar trades through both
  const r2 = simulate(fill, 0, true, 100, 99);
  assert.equal(r2.firstHit[1.5], 'S');
});

test('ob-backtest: retest trade fills at the zone edge and its features ignore the touch bar', () => {
  const day = sampleDay();
  const evs = backtestDay(day, { zones: ['wick'], stops: ['zone25'], rng: () => 0.5 });
  const e = evs.find(x => x.side === 'BULL' && x.barOfDay === 28 && x.touch === 1);
  assert.ok(e, 'first retest at bar 28');
  assert.equal(e.barsSinceBirth, 7);
  // the touch bar's own close/low must not leak into the features
  const tweaked = day.map((c, i) => (i === 28 ? [c[0], c[1], c[2], 99.9, 99.92, c[5]] : c));
  const e2 = backtestDay(tweaked, { zones: ['wick'], stops: ['zone25'], rng: () => 0.5 }).find(x => x.side === 'BULL' && x.barOfDay === 28);
  for (const k of ['zonePct', 'str', 'volRatio', 'excursionAtr', 'withVwap', 'dayMovePct']) assert.equal(e2[k], e[k], k);
  // the tape rallies after the retest: the 1.5R target prints before the stop
  assert.equal(e.firstHit[1.5], 'T');
});
