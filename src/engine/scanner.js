'use strict';

// All wire bounds are inclusive and in shares, rupees or percentage points.
const fields = ['volume', 'price', 'value', 'spread', 'depth'];
const metrics = {
  GAINERS: ['change', -1], LOSERS: ['change', 1], MOVERS: ['move', -1],
  VOLUME_DESC: ['volume', -1], VOLUME_ASC: ['volume', 1], VALUE: ['value', -1],
  RVOL: ['rvol', -1], POINTS: ['points', -1], PRICE_ASC: ['price', 1], PRICE_DESC: ['price', -1],
};

function bounds(input = {}) {
  const result = {};
  for (const name of fields) {
    const pair = input?.[name];
    if (pair == null) continue;
    if (!Array.isArray(pair) || pair.length !== 2 ||
        pair.some(n => n !== null && (!Number.isFinite(n) || n < 0)) ||
        (pair[0] != null && pair[1] != null && pair[0] > pair[1])) {
      throw new RangeError('Invalid ' + name + ' range');
    }
    if (pair.some(n => n != null)) result[name] = pair;
  }
  return result;
}

function bookMetrics(depth) {
  const bid = depth?.buy?.[0], ask = depth?.sell?.[0];
  const b = Number(bid?.price), a = Number(ask?.price);
  if (!(b > 0 && a >= b && bid.quantity > 0 && ask.quantity > 0)) return {};
  return { spread: 200 * (a - b) / (a + b), depth: Math.min(bid.quantity, ask.quantity) };
}

function scan(rows, filters, sort, session, now, live, baseline) {
  const ranges = Object.entries(bounds(filters));
  const metric = Object.hasOwn(metrics, sort) ? metrics[sort] : null;
  const result = [], seen = new Set();
  let stale = 0, missing = 0;
  for (const row of rows) {
    if (seen.has(row.symbol)) continue;
    seen.add(row.symbol);
    const outdated = (row.quoteDate && row.quoteDate !== session) ||
      (live && row.quoteAt && now - row.quoteAt > 120000);
    if (outdated) {
      stale++;
      if (metric || ranges.length) continue;
    }
    const volume = Number.isFinite(row.volume) && row.volume >= 0 ? row.volume : null;
    const actual = Number.isFinite(row.tradedValue) && row.tradedValue >= 0;
    const value = actual ? row.tradedValue :
      volume != null && row.quoteVwap > 0 ? volume * row.quoteVwap : null;
    const avg = baseline?.get(row.symbol);
    const change = row.chgPct;
    const data = {
      volume, value, estimated: !actual && value != null, price: row.ltp > 0 ? row.ltp : null,
      rvol: avg > 0 && volume != null ? volume / avg : null,
      change, move: Number.isFinite(change) ? Math.abs(change) : null,
      points: row.prev > 0 && row.ltp > 0 ? Math.abs(row.ltp - row.prev) : null,
      ...(!live || now - row.bookAt <= 30000 ? bookMetrics(row.book) : {}),
    };
    if ((sort === 'GAINERS' && !(change > 0)) || (sort === 'LOSERS' && !(change < 0))) continue;
    if ((metric && !Number.isFinite(data[metric[0]])) || ranges.some(([k]) => !Number.isFinite(data[k]))) {
      missing++;
      continue;
    }
    if (ranges.some(([k, [min, max]]) => (min != null && data[k] < min) || (max != null && data[k] > max))) continue;
    result.push({ ...row, liquidity: data, sortValue: metric ? data[metric[0]] : null });
  }
  return { rows: result, stale, missing, compare: metric ?
    (a,b) => metric[1] * (a.sortValue - b.sortValue) || a.symbol.localeCompare(b.symbol) : null };
}

// One full-quote sample per five-minute IST slot. Never infer historical volume
// from order quantities, partial candle backfills or today's running totals.
class VolumeHistory {
  constructor(db) {
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS ob_volume (day TEXT, slot INTEGER, samples TEXT, PRIMARY KEY(day,slot))');
  }
  slot(now, live) {
    return live ? Math.floor(((now + 19800000) % 86400000) / 300000) : 186;
  }
  record(rows, day, now, live) {
    const slot = this.slot(now, live);
    const key = day + '/' + slot;
    if (this.written === key) return;
    const samples = rows.filter(r => r.quoteDate === day && r.volume > 0).map(r => [r.symbol, r.volume]);
    if (!samples.length) return;
    this.db.prepare('INSERT OR IGNORE INTO ob_volume VALUES (?,?,?)').run(day, slot, JSON.stringify(samples));
    this.db.prepare("DELETE FROM ob_volume WHERE day < date(?, '-45 days')").run(day);
    this.written = key;
  }
  averages(day, now, live) {
    const slot = this.slot(now, live);
    const key = day + '/' + slot;
    if (this.key === key) return this.avg;
    const rows = this.db.prepare('SELECT samples FROM ob_volume WHERE day < ? AND slot = ? ORDER BY day DESC LIMIT 20').all(day, slot);
    const sums = new Map(), counts = new Map();
    for (const row of rows) for (const [symbol, volume] of JSON.parse(row.samples)) {
      sums.set(symbol, (sums.get(symbol) || 0) + volume);
      counts.set(symbol, (counts.get(symbol) || 0) + 1);
    }
    this.avg = new Map();
    for (const [symbol, total] of sums) if (counts.get(symbol) >= 3) this.avg.set(symbol, total / counts.get(symbol));
    this.key = key;
    return this.avg;
  }
}
module.exports = { scan, bounds, VolumeHistory };
