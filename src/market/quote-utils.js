'use strict';

const IST_OFFSET_MS = 5.5 * 3600 * 1000;

/**
 * Formats an epoch timestamp (ms) or ISO string into an IST YYYY-MM-DD date string.
 */
function istDateStr(tsOrIso) {
  if (tsOrIso === undefined || tsOrIso === null || tsOrIso === '') return '';
  const num =
    typeof tsOrIso === 'string' && !/^\d+$/.test(tsOrIso.trim())
      ? Date.parse(tsOrIso)
      : Number(tsOrIso);
  if (!Number.isFinite(num) || num <= 0) return '';
  return new Date(num + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Resting-book stats. `bookBuyPct` is the same information as `imb` (tbq vs tsq),
 * so it is exposed for display only and must NOT feed the `buy_pct` confluence check.
 */
function computeOrderBookStats(tbq, tsq) {
  const total = tbq + tsq;
  if (total <= 0) return { bookBuyPct: null, imb: null };
  const bookBuyPct = tbq > 0 && tsq > 0 ? Number(((tbq / total) * 100).toFixed(2)) : null;
  const imb = Number((((tbq - tsq) / total) * 100).toFixed(2));
  return { bookBuyPct, imb };
}

module.exports = {
  IST_OFFSET_MS,
  istDateStr,
  computeOrderBookStats,
};
