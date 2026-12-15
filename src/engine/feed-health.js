'use strict';

/**
 * Feed health: how old a stock's last trade is, and when that is worth flagging.
 *
 * Measured from the 1-minute tape (11 and 14 Dec 2026, 218 F&O stocks): a whole minute with no
 * trade is rare (about 0.3% of stock-minutes) and only 3–4 stocks a day ever go 2 minutes without
 * one (SHREECEM's longest gap was 7 minutes). So no trade for more than 2 minutes is unusual
 * enough to flag, without flagging the market's normal pauses.
 */

const QUIET_SEC = 120;
const IST_MS = 5.5 * 3600 * 1000;
const OPEN_MIN = 9 * 60 + 15;

/** 09:15 IST of the IST day containing `ms`, in epoch ms. */
function sessionOpenMs(ms) {
  const d = new Date(ms + IST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_MS + OPEN_MIN * 60000;
}

/**
 * Seconds since the stock last traded, counted from no earlier than today's 09:15, so the
 * previous day's last trade never reads as a gap at the open. Null while the market is closed or
 * when the time is unknown.
 */
function tradeAgeSec(lastTradeMs, nowMs, marketOpen) {
  if (!marketOpen) return null;
  const lt = Number(lastTradeMs);
  if (!(lt > 0) || !(nowMs > 0)) return null;
  const from = Math.max(lt, sessionOpenMs(nowMs));
  return Math.max(0, Math.round((nowMs - from) / 1000));
}

/**
 * A WebSocket can stay open while the feed behind it dies (14 Dec 2026: stocks ticking per minute
 * fell from 218 to 77, 32, then 1 between 14:10 and 14:14, with no close or error), so a close
 * handler never fires, and a "no tick at all" check can be fooled by the one stock still trickling
 * in. So the test is breadth: while NSE is open every one of the 218 F&O stocks ticks within
 * seconds, and fewer than 10% (or 5) ticking in the last minute means the socket is dead.
 * After each (re)connect the socket gets a grace period before it is judged — 45 s, doubling with
 * each reconnect that brings nothing back (90 s, 180 s, then every 5 min) — so a real exchange
 * halt is not hammered with reconnects.
 */
const ACTIVE_WINDOW_MS = 60000;
const SILENT_MS = 45000;
const SILENT_MAX_MS = 5 * 60000;

function silentLimitMs(streak = 0) {
  return Math.min(SILENT_MAX_MS, SILENT_MS * 2 ** Math.max(0, streak));
}

/** How many stocks ticked in the last ACTIVE_WINDOW_MS. */
function activeCount(tickAtBySymbol, nowMs) {
  let n = 0;
  for (const t of tickAtBySymbol.values()) if (nowMs - t <= ACTIVE_WINDOW_MS) n++;
  return n;
}

/** True when an open socket, past its grace period, has almost no stocks ticking in market hours. */
function socketSilent({ marketOpen, connected, nowMs, openedMs = 0, activeStocks = 0, subscribed = 0, streak = 0 }) {
  if (!marketOpen || !connected || !(subscribed > 0)) return false;
  if (nowMs - (Number(openedMs) || 0) <= silentLimitMs(streak)) return false;
  return activeStocks < Math.max(5, Math.ceil(subscribed * 0.1));
}

module.exports = { QUIET_SEC, SILENT_MS, ACTIVE_WINDOW_MS, sessionOpenMs, tradeAgeSec, silentLimitMs, activeCount, socketSilent };
