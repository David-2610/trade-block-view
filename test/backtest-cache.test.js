'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { lastClosedSession, lastFullDay, cacheCoveredTo, fetchSymbol } = require('../scripts/backtest-ob');

const ist = (day, hh, mm = 0) => Date.parse(`${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`);
// one session's 3-minute bars, 09:15 up to (not including) `untilMin` minutes past midnight IST
function sessionBars(day, untilMin = 15 * 60 + 30) {
  const bars = [];
  for (let m = 9 * 60 + 15; m < untilMin; m += 3) {
    const ts = ist(day, Math.floor(m / 60), m % 60);
    bars.push({ ts, o: 100, h: 101, l: 99, c: 100.5, v: 1000 });
  }
  return bars;
}
const rows = bars => bars.map(b => [Math.floor(b.ts / 1000), b.o, b.h, b.l, b.c, b.v]);

// an Upstox stand-in: historical requests return the bars of the days they span, minus `today`
// (as the real endpoint does); the intraday request returns `today`'s bars
function fakeUpstox(byDay, { today, fail } = {}) {
  const calls = [];
  return {
    calls,
    getInstrumentKey: () => 'NSE_EQ|TEST',
    normalizeRawCandles: c => c,
    async apiRequest(url) {
      calls.push(url);
      if (fail) throw new Error(fail);
      if (url.includes('/intraday/')) return { data: { candles: byDay[today] || [] } };
      const [, to, from] = url.match(/minutes\/3\/(\d{4}-\d\d-\d\d)\/(\d{4}-\d\d-\d\d)$/);
      const candles = Object.keys(byDay)
        .filter(d => d >= from && d <= to && d !== today)
        .flatMap(d => byDay[d]);
      return { data: { candles } };
    },
  };
}

function tmpCache(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const noPause = async () => {};

test('lastClosedSession: today only after 15:35 IST, and never a weekend or holiday', () => {
  // Mon 14 Dec 2026; Fri 11 Dec before it
  assert.strictEqual(lastClosedSession(ist('2026-12-14', 20)), '2026-12-14');
  assert.strictEqual(lastClosedSession(ist('2026-12-14', 15, 35)), '2026-12-14');
  assert.strictEqual(lastClosedSession(ist('2026-12-14', 15, 34)), '2026-12-11', 'last bar not final yet');
  assert.strictEqual(lastClosedSession(ist('2026-12-14', 12)), '2026-12-11', 'mid-session');
  assert.strictEqual(lastClosedSession(ist('2026-12-14', 8)), '2026-12-11', 'pre-open');
  assert.strictEqual(lastClosedSession(ist('2026-12-12', 18)), '2026-12-11', 'Saturday');
  // Tue 3 Mar 2026 is an NSE holiday
  assert.strictEqual(lastClosedSession(ist('2026-03-03', 18)), '2026-03-02', 'holiday');
});

test('a cache only covers the days it has full bars for, whatever `to` it was saved with', () => {
  const bars = rows([...sessionBars('2026-12-10'), ...sessionBars('2026-12-11')]);
  assert.strictEqual(lastFullDay(bars), '2026-12-11');
  // the stale-cache case: saved as covering Monday, with no Monday bars
  assert.strictEqual(cacheCoveredTo({ to: '2026-12-14', candles: bars }), '2026-12-11');
  // a day cut short (saved mid-session) is not full: the day before it is
  const cut = rows([...sessionBars('2026-12-11'), ...sessionBars('2026-12-14', 14 * 60)]);
  assert.strictEqual(lastFullDay(cut), '2026-12-11');
  // `to` still caps it: a mid-session save of a whole-looking day
  assert.strictEqual(cacheCoveredTo({ to: '2026-12-10', candles: bars }), '2026-12-10');
  assert.strictEqual(lastFullDay([]), '');
});

test('after the close, today comes from the intraday endpoint and a stale cache heals', async t => {
  const dir = tmpCache(t);
  const byDay = { '2026-12-11': sessionBars('2026-12-11'), '2026-12-14': sessionBars('2026-12-14') };
  // what the old script left: `to` says Monday, the bars stop on Friday
  fs.writeFileSync(
    path.join(dir, 'TEST.json'),
    JSON.stringify({ symbol: 'TEST', from: '2026-09-15', to: '2026-12-14', candles: rows(byDay['2026-12-11']) })
  );
  const up = fakeUpstox(byDay, { today: '2026-12-14' });
  const now = ist('2026-12-14', 20);
  const candles = await fetchSymbol(up, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: false, pause: noPause });

  assert.deepStrictEqual(up.calls, [
    '/v3/historical-candle/NSE_EQ%7CTEST/minutes/3/2026-12-14/2026-12-11',
    '/v3/historical-candle/intraday/NSE_EQ%7CTEST/minutes/3',
  ]);
  assert.strictEqual(lastFullDay(candles), '2026-12-14');
  assert.strictEqual(candles.length, 250, 'Friday kept once, Monday added');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'TEST.json'), 'utf8'));
  assert.strictEqual(saved.to, '2026-12-14');
  assert.strictEqual(saved.from, '2026-09-15');
  assert.ok(!fs.existsSync(path.join(dir, 'TEST.json.tmp')));

  // now current: no requests
  const again = fakeUpstox(byDay, { today: '2026-12-14' });
  await fetchSymbol(again, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: false, pause: noPause });
  assert.deepStrictEqual(again.calls, []);
});

test('mid-session, today is neither fetched nor recorded as covered', async t => {
  const dir = tmpCache(t);
  const byDay = { '2026-12-10': sessionBars('2026-12-10'), '2026-12-11': sessionBars('2026-12-11') };
  fs.writeFileSync(
    path.join(dir, 'TEST.json'),
    JSON.stringify({ symbol: 'TEST', from: '2026-09-15', to: '2026-12-10', candles: rows(byDay['2026-12-10']) })
  );
  const up = fakeUpstox(byDay, { today: '2026-12-14' });
  const now = ist('2026-12-14', 12);
  await fetchSymbol(up, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: false, pause: noPause });
  assert.strictEqual(up.calls.length, 1);
  assert.ok(!up.calls[0].includes('/intraday/'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'TEST.json'), 'utf8')).to, '2026-12-11');

  // Friday is the last closed session, and the cache now has it
  const again = fakeUpstox(byDay, { today: '2026-12-14' });
  await fetchSymbol(again, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: false, pause: noPause });
  assert.deepStrictEqual(again.calls, []);
});

test('a failed fetch leaves the cache for the offline fallback; an unreadable cache is refetched', async t => {
  const dir = tmpCache(t);
  const fri = sessionBars('2026-12-11');
  const file = path.join(dir, 'TEST.json');
  fs.writeFileSync(file, JSON.stringify({ symbol: 'TEST', from: '2026-09-15', to: '2026-12-11', candles: rows(fri) }));
  const now = ist('2026-12-14', 20);
  const down = fakeUpstox({}, { fail: 'socket hang up' });
  await assert.rejects(
    fetchSymbol(down, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: false, pause: noPause }),
    /socket hang up/
  );
  assert.strictEqual(down.calls.length, 4, 'tried four times');
  const kept = await fetchSymbol(down, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: true });
  assert.strictEqual(kept.length, fri.length);

  // a run killed mid-write used to leave half a file behind
  fs.writeFileSync(file, '{"symbol":"TEST","from":"2026-09-15","to":"2026-12-11","candles":[[17');
  const up = fakeUpstox({ '2026-12-11': fri, '2026-12-14': sessionBars('2026-12-14') }, { today: '2026-12-14' });
  const candles = await fetchSymbol(up, 'TEST', now - 90 * 86400000, now, { cacheDir: dir, offline: false, pause: noPause });
  assert.strictEqual(lastFullDay(candles), '2026-12-14');
  assert.ok(up.calls.length > 2, 'the whole window, not just the last day');
});

test('the refresh log says why a run failed instead of echoing the command line', () => {
  const { TradeBlockViewService } = require('../src/service/flow-service');
  const cmd = new Error('Command failed: node scripts/backtest-ob.js --days 90 --trend x --quiet\n');
  assert.strictEqual(
    TradeBlockViewService.ruleTrendFailure(Object.assign(cmd, { killed: true, signal: 'SIGTERM', code: null }), '\nRELIANCE: socket hang up', 15 * 60000),
    'refresh failed (timed out after 15 min): RELIANCE: socket hang up'
  );
  const exit = Object.assign(new Error('Command failed: node scripts/backtest-ob.js'), { killed: false, code: 1 });
  assert.strictEqual(
    TradeBlockViewService.ruleTrendFailure(exit, '\n40/218 symbols could not be refreshed (first: A: x); nothing written\n', 15 * 60000),
    'refresh failed (exit 1): 40/218 symbols could not be refreshed (first: A: x); nothing written'
  );
  assert.strictEqual(TradeBlockViewService.ruleTrendFailure(exit, '', 15 * 60000), 'refresh failed (exit 1): Command failed: node scripts/backtest-ob.js');
  assert.strictEqual(TradeBlockViewService.lastLine('\n\n'), '');
});

test('the Upstox request timeout is opt-in, and a body cut off by it is an error, not an empty answer', async t => {
  const { UpstoxClient } = require('../src/upstox/client');
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const seen = [];
  let body = async () => ({ data: { candles: [] } });
  globalThis.fetch = async (_url, opts) => {
    seen.push(opts.signal);
    return { status: 200, ok: true, headers: new Headers(), json: () => body() };
  };
  const opts = { tokenFile: path.join(os.tmpdir(), 'no-such-upstox-token.json') };
  await new UpstoxClient(opts)._fetchJson('/v3/x', 'tok');
  assert.strictEqual(seen[0], undefined, 'the live dashboard keeps waiting as before');
  const timed = new UpstoxClient({ ...opts, requestTimeoutMs: 30000 });
  await timed._fetchJson('/v3/x', 'tok');
  assert.ok(seen[1] instanceof AbortSignal);
  body = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  await assert.rejects(timed._fetchJson('/v3/x', 'tok'), { name: 'TimeoutError' });
  body = async () => {
    throw new SyntaxError('Unexpected end of JSON input');
  };
  assert.deepStrictEqual((await timed._fetchJson('/v3/x', 'tok')).json, {}, 'a non-JSON body still reads as {}');
});
