'use strict';

const origin = 'https://groww.in';
const cache = new Map();

async function lookup(symbol, isin, request) {
  const options = { signal: AbortSignal.timeout(8000), redirect: 'error' };
  const search = new URL('/v1/api/search/v3/query/global/st_query', origin);
  search.search = new URLSearchParams({ query: symbol, page: 0, size: 20 });
  const response = await request(search, options);
  if (!response.ok) throw new Error('Groww search unavailable');
  const rows = (await response.json()).data?.content;
  if (!Array.isArray(rows)) throw new Error('Unexpected Groww response');
  const matches = rows.filter(r => r.entity_type === 'Stocks' &&
    r.nse_scrip_code === symbol && r.isin === isin);
  const slug = matches[0]?.search_id;
  if (matches.length !== 1 || !/^[a-z0-9-]+$/.test(slug || '')) return null;

  // Confirm the stock's own terminal link, never fall back to a public quote.
  const quote = await request(origin + '/stocks/' + slug, options);
  if (!quote.ok) throw new Error('Groww listing unavailable');
  const html = await quote.text();
  const path = '/charts/stocks/' + slug + '?exchange=NSE';
  return html.includes('href="' + origin + path + '"') || html.includes('href="' + path + '"')
    ? origin + path : null;
}

async function resolveGroww(symbol, isin, request = fetch) {
  if (!symbol || !/^IN[A-Z0-9]{10}$/.test(isin || '')) return null;
  const key = symbol + ':' + isin;
  const hit = cache.get(key);
  if (hit?.expires > Date.now()) return hit.promise;
  const entry = { expires: Date.now() + 60000 };
  entry.promise = lookup(symbol, isin, request).then(url => {
    if (url) entry.expires = Date.now() + 6 * 3600000;
    return url;
  }).catch(error => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, entry);
  return entry.promise;
}

module.exports = { resolveGroww };
