'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LivePathTracker } = require('../src/engine/live-path');
const { compactIntradayPath } = require('../src/engine/intraday-path');

const at = hhmm => Date.parse(`2026-12-11T${hhmm}:00+05:30`);

test('live path: ticks build 3-minute candles by session slot; backfill merges without duplicating', () => {
  const t = new LivePathTracker({ intervalMin: 3 });
  t.tick('X', 100, at('09:15'));
  t.tick('X', 101, at('09:16'));
  t.tick('X', 99.5, at('09:17'));
  t.tick('X', 100.5, at('09:18'));                 // next slot
  t.tick('X', 100, at('08:59'));                   // pre-open: ignored
  let c = t.candles('X', at('09:20'));
  assert.equal(c.length, 2);
  assert.deepEqual(c[0].slice(1, 5), [100, 101, 99.5, 99.5]);
  assert.equal(c[1][4], 100.5);
  assert.equal(c[0][0], at('09:15') / 1000);
  assert.equal(c[1][0], at('09:18') / 1000);

  // backfill (Upstox objects): fills earlier slots, keeps the live close of a slot already ticking
  t.seed('X', [
    { ts: at('09:15'), o: 99.8, h: 102, l: 99.4, c: 100.9, v: 500 },
    { ts: at('09:18'), o: 100.4, h: 100.7, l: 100.3, c: 100.6, v: 300 },
    { ts: Date.parse('2026-12-10T09:15:00+05:30'), o: 1, h: 1, l: 1, c: 1, v: 1 }, // yesterday: ignored
  ], at('09:20'));
  c = t.candles('X', at('09:20'));
  assert.equal(c.length, 2);
  assert.deepEqual(c[0].slice(1, 5), [99.8, 102, 99.4, 99.5]);   // live close kept, range widened
  assert.ok(t.isSeeded('X', at('09:20')));

  // the weekend still shows Friday's session; the next trading session starts empty
  assert.equal(t.candles('X', Date.parse('2026-12-12T11:00:00+05:30')).length, 2);
  assert.deepEqual(t.candles('X', Date.parse('2026-12-14T09:20:00+05:30')), []);
});

test('live path: one 1-minute tape gives consistent 3- and 5-minute candles, volume from vtt, and survives a restart', () => {
  const t = new LivePathTracker();               // 1-minute by default
  const px = [100, 101, 102, 101.5, 103, 102.5, 104, 103, 105, 104.5];
  px.forEach((p, i) => t.tick('Y', p, at('09:15') + i * 60000 + 5000, 1000 + 100 * i));
  const m1 = t.candles('Y', at('09:30'));
  assert.equal(m1.length, 10);
  assert.equal(m1[1][5], 100);                   // vtt 1000 → 1100: 100 traded in the 09:16 bar
  const m3 = t.candles('Y', at('09:30'), 3);
  assert.deepEqual(m3.map(c => c[4]), [102, 102.5, 105, 104.5]);        // closes of 09:15/18/21/24
  assert.deepEqual(m3[0].slice(1, 4), [100, 102, 100]);                 // o / h / l over 3 bars
  const m5 = t.candles('Y', at('09:30'), 5);
  assert.deepEqual(m5.map(c => c[4]), [103, 104.5]);
  assert.equal(m5[1][0], at('09:20') / 1000);
  // the last 5-minute close equals the last 3-minute close: chart and lane end at the same price
  assert.equal(m5[m5.length - 1][4], m3[m3.length - 1][4]);

  t.seed('Y', [], at('09:30'));                  // empty-but-successful backfill still counts
  const saved = JSON.parse(JSON.stringify(t.toJSON(at('09:30'))));
  const r = new LivePathTracker();
  assert.equal(r.restore(saved, at('09:31')), 1);
  assert.deepEqual(r.candles('Y', at('09:31'), 3), m3);
  assert.ok(r.isSeeded('Y', at('09:31')));
  assert.equal(new LivePathTracker().restore(saved, Date.parse('2026-12-12T10:00:00+05:30')), 1); // Saturday: still Friday's session
  assert.equal(new LivePathTracker().restore(saved, Date.parse('2026-12-14T10:00:00+05:30')), 0); // Monday's session is a new one
});

test('intraday path: basis points from the previous close; another day is never today', () => {
  const tuples = [
    [at('09:15') / 1000, 101, 102, 100.5, 101.5, 10],
    [at('09:18') / 1000, 101.5, 103, 101, 102, 10],
  ];
  const p = compactIntradayPath(tuples, 100, 3, { day: '2026-12-11' });
  assert.deepEqual(p, { iv: 3, t0: 555, o: 100, c: [150, 200] });
  assert.equal(compactIntradayPath(tuples, 100, 3, { day: '2026-12-12' }), null);   // stale session
  assert.equal(compactIntradayPath([], 100), null);
  assert.equal(compactIntradayPath(tuples, 0), null);
});

test('live path: the session shown when the market is closed is the last trading session', () => {
  const { sessionDay, sessionLive } = require('../src/engine/live-path');
  const ist = s => Date.parse(`${s}+05:30`);
  assert.equal(sessionDay(ist('2026-12-11T10:00:00')), '2026-12-11');   // Friday, trading
  assert.equal(sessionDay(ist('2026-12-11T16:30:00')), '2026-12-11');   // Friday evening: still Friday
  assert.equal(sessionDay(ist('2026-12-12T11:00:00')), '2026-12-11');   // Saturday
  assert.equal(sessionDay(ist('2026-12-14T08:59:00')), '2026-12-11');   // Monday pre-open: Friday
  assert.equal(sessionDay(ist('2026-12-14T09:15:00')), '2026-12-14');   // Monday open
  assert.equal(sessionDay(ist('2026-11-24T12:00:00')), '2026-11-23');   // holiday (Gurunanak Jayanti): Monday before
  assert.equal(sessionLive(ist('2026-12-11T15:29:00')), true);
  assert.equal(sessionLive(ist('2026-12-11T15:30:00')), false);
  assert.equal(sessionLive(ist('2026-12-12T11:00:00')), false);
});

test('live path: gaps in the tape are filled so candle i is always 09:15 + i × interval', () => {
  const t = new LivePathTracker();
  const at = hhmm => Date.parse(`2026-12-11T${hhmm}:00+05:30`);
  t.tick('Z', 100, at('09:15'));
  t.tick('Z', 101, at('09:16'));
  t.tick('Z', 105, at('09:27'));          // nothing arrived for 09:17–09:26
  const m3 = t.candles('Z', at('09:30'), 3);
  assert.equal(m3.length, 5);              // 09:15, 09:18, 09:21, 09:24, 09:27 — no slot skipped
  assert.deepEqual(m3.map(c => c[4]), [101, 101, 101, 101, 105]);
  assert.deepEqual(m3[1].slice(1, 6), [101, 101, 101, 101, 0]);   // a filled bucket: flat at the last close, no volume
  assert.equal(m3[4][0], at('09:27') / 1000);
});

test('live path: refresh while trading every 15 minutes, once after the close, never again that evening', () => {
  const t = new LivePathTracker();
  const at = s => Date.parse(`2026-12-11T${s}:00+05:30`);
  assert.equal(t.needsRefresh('R', at('10:00')), true);             // never fetched
  t.seed('R', [], at('10:00'));
  assert.equal(t.needsRefresh('R', at('10:10')), false);
  assert.equal(t.needsRefresh('R', at('10:16')), true);             // 15+ minutes while trading
  t.seed('R', [], at('15:20'));
  assert.equal(t.needsRefresh('R', at('15:45')), true);             // not refreshed since the close
  t.seed('R', [], at('15:46'));
  assert.equal(t.needsRefresh('R', at('20:00')), false);            // complete; nothing more to fetch
  assert.equal(t.needsRefresh('R', Date.parse('2026-12-12T11:00:00+05:30')), false); // Saturday: same session
});

test('tape flow: POC, CVD and buy % from 1-minute candles', () => {
  const { tapeFlowStats } = require('../src/engine/tape-flow');
  const t0 = Date.parse('2026-12-11T09:15:00+05:30') / 1000;
  // [t, o, h, l, c, v]: two up bars, one down bar, one flat bar above the previous close, one flat bar
  const bars = [
    [t0, 100, 101, 99.8, 100.8, 1000],        // up   +1000
    [t0 + 60, 100.8, 101.2, 100.6, 101, 3000], // up   +3000  (heavy volume around 100.6–101.2)
    [t0 + 120, 101, 101.1, 100.4, 100.5, 500], // down −500
    [t0 + 180, 100.7, 100.7, 100.7, 100.7, 200], // flat, above prev close 100.5 → up +200
    [t0 + 240, 100.7, 100.9, 100.6, 100.7, 0],   // no volume: ignored
    [t0 + 300, 100.7, 101, 100.6, 100.7, 300], // flat, equal to prev close → no side
  ];
  const v = tapeFlowStats(bars, { bins: 20 });
  assert.equal(v.bars, 5);
  assert.equal(v.volume, 5000);
  assert.equal(v.cvd, 1000 + 3000 - 500 + 200);
  assert.equal(v.buyPct, Math.round(4200 / 4700 * 10000) / 100);
  assert.ok(v.poc > 100.6 && v.poc < 101.2, `POC ${v.poc} sits where most volume traded`);
  assert.equal(tapeFlowStats(bars.slice(0, 3)), null);   // too few bars
});
