'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { dailyOiSeries, oiBefore, oiOn, buildupOf, stockOi } = require('../src/engine/oi-buildup');

const day = d => Date.parse(`${d}T00:00:00+05:30`);

test('oi: daily candles become an IST-dated series; prior close is the last day before', () => {
  const s = dailyOiSeries([
    { ts: day('2026-12-09'), c: 1329.3, oi: 157659000 },
    { ts: day('2026-12-10'), c: 1285.6, oi: 157163500 },
    { ts: day('2026-12-11'), c: 1291, oi: 154922500 },
  ]);
  assert.deepEqual(s.map(r => r.d), ['2026-12-09', '2026-12-10', '2026-12-11']);
  assert.equal(oiBefore(s, '2026-12-11'), 157163500);
  assert.equal(oiOn(s, '2026-12-11'), 154922500);
  assert.equal(oiOn(s, '2026-12-14'), null);
  assert.equal(oiBefore(s, '2026-12-09'), 0, 'no earlier session: contract did not exist');
});

test('oi: build-up quadrant', () => {
  assert.equal(buildupOf(1.2, 3), 'LONG BUILD-UP');
  assert.equal(buildupOf(-1.2, 3), 'SHORT BUILD-UP');
  assert.equal(buildupOf(1.2, -3), 'SHORT COVERING');
  assert.equal(buildupOf(-1.2, -3), 'LONG UNWINDING');
  assert.equal(buildupOf(NaN, 3), null);
});

test('oi: near + next contracts are summed; the official close wins over live OI once published', () => {
  const seriesByKey = {
    A: [{ d: '2026-12-10', oi: 900 }, { d: '2026-12-11', oi: 800 }],
    B: [{ d: '2026-12-10', oi: 100 }, { d: '2026-12-11', oi: 300 }],
  };
  const contracts = [{ key: 'A' }, { key: 'B' }];
  // after the close, no live feed: the session's own daily OI (800 + 300) vs prior (900 + 100)
  const closed = stockOi({ contracts, seriesByKey, live: null, day: '2026-12-11', priceChgPct: 0.4 });
  assert.deepEqual(closed, { oi: 1100, prevOi: 1000, oiChgPct: 10, buildup: 'LONG BUILD-UP', src: 'CLOSE' });
  // the official close is preferred even when a (drifted) live figure exists
  assert.equal(stockOi({ contracts, seriesByKey, live: { oi: 1300 }, day: '2026-12-11', priceChgPct: 0.4 }).oi, 1100);
  // while it trades (no daily candle for the day yet): live feed vs previous close
  const trading = { A: seriesByKey.A.slice(0, 1), B: seriesByKey.B.slice(0, 1) };
  const live = stockOi({ contracts, seriesByKey: trading, live: { oi: 950 }, day: '2026-12-11', priceChgPct: -2 });
  assert.equal(live.oiChgPct, -5);
  assert.equal(live.buildup, 'LONG UNWINDING');
  assert.equal(live.src, 'LIVE');
});

test('oi: no partial answers', () => {
  const contracts = [{ key: 'A' }, { key: 'B' }];
  // one contract's history not fetched yet
  assert.equal(stockOi({ contracts, seriesByKey: { A: [{ d: '2026-12-10', oi: 5 }] }, live: { oi: 9 }, day: '2026-12-11', priceChgPct: 1 }), null);
  // live session, no live OI and no daily candle for today yet
  const seriesByKey = { A: [{ d: '2026-12-10', oi: 5 }], B: [{ d: '2026-12-10', oi: 5 }] };
  assert.equal(stockOi({ contracts, seriesByKey, live: null, day: '2026-12-11', priceChgPct: 1 }), null);
  // no prior OI at all
  assert.equal(stockOi({ contracts, seriesByKey: { A: [], B: [] }, live: { oi: 9 }, day: '2026-12-11', priceChgPct: 1 }), null);
  assert.equal(stockOi({ contracts: [], seriesByKey, live: null, day: '2026-12-11', priceChgPct: 1 }), null);
});
