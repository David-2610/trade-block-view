'use strict';

function circuitSide({ ltp, upperLimit, lowerLimit, chgPct }) {
  const limit = chgPct > 0 ? upperLimit : lowerLimit;
  if (!Number(chgPct) || !(limit > 0 && ltp > 0)) return null;
  if (Math.round(ltp * 100) !== Math.round(limit * 100)) return null;
  return chgPct > 0 ? 'upper' : 'lower';
}

// Reserve the three largest moves. For remaining slots, use a logarithmic
// liquidity adjustment so a single high-turnover stock cannot dominate.
function rankMovers(rows, bull, compare) {
  rows.sort(compare);
  if (rows.length <= 20) return;
  const activity = rows.slice(3).map(row => {
    const turnoverCr = Math.max(0, row.turnover || 0) / 1e7;
    const flowCr = Math.max(0, (bull ? 1 : -1) * (row.rupeeFlowCr || 0));
    const score = Math.abs(row.chgPct || 0) *
      (1 + 0.35 * Math.log1p(turnoverCr) + 0.15 * Math.log1p(flowCr));
    return { row, score };
  });
  activity.sort((a, b) => b.score - a.score);
  const selected = new Set(activity.slice(0, 17).map(x => x.row));
  const rest = rows.slice(3);
  rows.splice(3, rest.length, ...rest.filter(c => selected.has(c)), ...rest.filter(c => !selected.has(c)));
}

module.exports = { circuitSide, rankMovers };
