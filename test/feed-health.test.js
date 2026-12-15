'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { QUIET_SEC, sessionOpenMs, tradeAgeSec } = require('../src/engine/feed-health');

// 14 Dec 2026 in IST
const ist = (h, m, s = 0) => Date.UTC(2026, 11, 14, h, m, s) - 5.5 * 3600 * 1000;

test('sessionOpenMs is 09:15 IST of the same IST day', () => {
  assert.strictEqual(sessionOpenMs(ist(13, 31)), ist(9, 15));
  assert.strictEqual(sessionOpenMs(ist(0, 5)), ist(9, 15)); // just after IST midnight, still that day
});

test('tradeAgeSec counts seconds since the last trade while open', () => {
  assert.strictEqual(tradeAgeSec(ist(13, 30, 0), ist(13, 31, 30), true), 90);
  assert.strictEqual(tradeAgeSec(ist(13, 28, 0), ist(13, 31, 0), true) >= QUIET_SEC, true);
});

test('the previous session never reads as a gap at the open', () => {
  const yClose = ist(15, 29) - 86400000;
  assert.strictEqual(tradeAgeSec(yClose, ist(9, 15, 20), true), 20);
});

test('null while closed or without a trade time; never negative', () => {
  assert.strictEqual(tradeAgeSec(ist(13, 30), ist(16, 0), false), null);
  assert.strictEqual(tradeAgeSec(null, ist(13, 30), true), null);
  assert.strictEqual(tradeAgeSec(0, ist(13, 30), true), null);
  // exchange clock a little ahead of ours
  assert.strictEqual(tradeAgeSec(ist(13, 30, 2), ist(13, 30, 0), true), 0);
});

const { socketSilent, silentLimitMs, activeCount } = require('../src/engine/feed-health');

test('a socket is judged on how many stocks tick, after a grace period that backs off', () => {
  const base = { marketOpen: true, connected: true, nowMs: ist(14, 20), openedMs: ist(13, 41), subscribed: 218, streak: 0 };
  assert.strictEqual(socketSilent({ ...base, activeStocks: 218 }), false);
  assert.strictEqual(socketSilent({ ...base, activeStocks: 32 }), false); // thinning, still above 10%
  assert.strictEqual(socketSilent({ ...base, activeStocks: 1 }), true); // one stock trickling in: dead
  assert.strictEqual(socketSilent({ ...base, activeStocks: 0, marketOpen: false }), false);
  assert.strictEqual(socketSilent({ ...base, activeStocks: 0, connected: false }), false); // the close handler owns that
  // grace after a (re)connect: 45 s, then 90 s, 180 s, capped at 5 min
  assert.strictEqual(socketSilent({ ...base, activeStocks: 0, openedMs: base.nowMs - 30000 }), false);
  assert.strictEqual(socketSilent({ ...base, activeStocks: 0, openedMs: base.nowMs - 60000, streak: 1 }), false);
  assert.strictEqual(socketSilent({ ...base, activeStocks: 0, openedMs: base.nowMs - 100000, streak: 1 }), true);
  assert.deepStrictEqual([0, 1, 2, 3, 9].map(silentLimitMs), [45000, 90000, 180000, 300000, 300000]);
});

test('activeCount counts stocks that ticked in the last minute', () => {
  const now = ist(14, 20);
  const m = new Map([['A', now - 1000], ['B', now - 59000], ['C', now - 61000]]);
  assert.strictEqual(activeCount(m, now), 2);
});

test('the Upstox client reconnects an open socket that has gone quiet, and leaves a live one alone', () => {
  const { UpstoxClient } = require('../src/upstox/client');
  const up = Object.create(UpstoxClient.prototype);
  const now = ist(14, 20);
  let reconnects = 0;
  Object.assign(up, {
    ws: {}, wsConnected: true, wsOpenedAt: ist(13, 41), wsEquityKeys: 218, wsSilentStreak: 0, wsSilentReconnects: 0,
    wsTickAtBySymbol: new Map(Array.from({ length: 218 }, (_, i) => [`S${i}`, now - 2000])),
    stopWebSocket() { this.ws = null; this.wsConnected = false; },
    connectWebSocketInternal: async () => { reconnects++; },
  });
  const warn = console.warn; console.warn = () => {};
  try {
    assert.strictEqual(up.checkWsSilence(now), false); // all 218 live
    // 14 Dec: everything stops but one stock
    up.wsTickAtBySymbol = new Map(Array.from({ length: 218 }, (_, i) => [`S${i}`, i === 0 ? now - 2000 : ist(14, 13)]));
    assert.strictEqual(up.checkWsSilence(now), true);
    assert.strictEqual(reconnects, 1);
    assert.strictEqual(up.wsSilentStreak, 1);
    assert.strictEqual(up.wsSilentReconnects, 1);
  } finally {
    console.warn = warn;
  }
});
