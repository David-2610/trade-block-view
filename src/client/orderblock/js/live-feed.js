/* OrderBlock 5-Stage Visual Funnel Live Feed (Real-Time Upstox NSE F&O) */
(function () {
  "use strict";
  var feed = window.OBF_FEED = {
    data: null,
    etag: "",
    onUpdate: null,
    onStatus: null,
    status: { state: "LIVE", mode: "rest" },
    // when fresh market data last reached this page (a new tick batch or poll); the header flags a
    // stalled feed from it, since a dead feed sends nothing to say so
    dataAt: Date.now(),
    filter: { sector: "ALL", side: "ALL", sort: "MAX_GAINS" }
  };
  feed.filters = {};
  feed.mode = 'balanced';
  try {
    const saved = JSON.parse(localStorage.getItem('ob_scanner_v1') || '{}');
    const factors = [1, 1000, 100000, 10000000];
    for (const key of ['volume', 'price', 'value', 'spread', 'depth']) {
      const pref = saved.preferences?.[key];
      if (!pref || !factors.includes(pref.unit) || !Array.isArray(pref.values) ||
          pref.values.length !== 2 || !pref.values.every(v => v == null || (Number.isFinite(v) && v >= 0))) continue;
      const pair = pref.values.map(v => v == null ? null : Number((v * pref.unit).toPrecision(15)));
      if (pair.some(n => n != null && !Number.isFinite(n)) || (pair[1] != null && pair[0] > pair[1])) continue;
      feed.filters[key] = pair;
      (feed.preferences ||= {})[key] = pref;
    }
    feed.mode = localStorage.getItem('ob_perf') || 'balanced';
  } catch {}
  var LG = window.OBF_LOGOS = { v: "", m: {} };
  var PEEK = window.OB_PEEK = /[?&]peek=1(?:&|$)/.test(location.search);
  window.OB_LOCKED = 0;
  var ready;
  feed.ready = new Promise(function (r) { ready = r; });

  feed.chart = function () { return Promise.resolve(null); };

  function makeEmptySnapshot(errMsg) {
    return {
      meta: {
        status: "no_data",
        error: errMsg || "No market data available from Upstox API.",
        counts: { all: 0, bull: 0, bear: 0, universeTotal: 0 },
        allSectors: [],
        filter: {
          sector: feed.filter.sector,
          side: feed.filter.side,
          sort: feed.filter.sort
        }
      },
      sectors: [],
      stocks: []
    };
  }

  function deliver(d) {
    feed.at = Date.now();
    if (!feed.data) {
      feed.data = d;
      ready();
    } else if (feed.onUpdate) {
      feed.data = d;
      feed.onUpdate(d);
    }
  }

  var lastReloadAt = 0, staleWhileHidden = false;
  var busy = false, revision = 0, queued = false;
  var nextRender = 0;
  function schedule() {
    if (nextRender) return;
    const delay = feed.mode === 'eco' ? 5000 : feed.mode === 'high' ? 1000 : 2500;
    nextRender = setTimeout(function () {
      nextRender = 0;
      if (typeof document !== 'undefined' && document.hidden) staleWhileHidden = true;
      else if (busy) queued = true;
      else load();
    }, Math.max(0, delay - (Date.now() - lastReloadAt)));
  }
  function load(opts) {
    if (opts) {
      if (opts.sector !== undefined) feed.filter.sector = opts.sector;
      if (opts.side !== undefined) feed.filter.side = opts.side;
      if (opts.sort !== undefined) feed.filter.sort = opts.sort;
    }
    if (busy && !opts) return Promise.resolve();
    if (nextRender) { clearTimeout(nextRender); nextRender = 0; }
    const current = ++revision;
    busy = true;
    queued = false;
    lastReloadAt = Date.now();
    var qs = "?sector=" + encodeURIComponent(feed.filter.sector) +
             "&side=" + encodeURIComponent(feed.filter.side) +
             "&sort=" + encodeURIComponent(feed.filter.sort) +
             (Object.keys(feed.filters).length ? '&filters=' + encodeURIComponent(JSON.stringify(feed.filters)) : '');
    return fetch("/api/ob/live/snapshot" + qs, { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("Upstox snapshot failed (HTTP " + res.status + ")");
        return res.json();
      })
      .then(function (d) {
        if (revision !== current) return;
        if (!d || !Array.isArray(d.stocks) || !d.stocks.length) {
          var errMsg = (d && d.meta && d.meta.error) || "No live stocks returned by Upstox.";
          deliver(d && d.meta ? d : makeEmptySnapshot(errMsg));
          return;
        }
        deliver(d);
      })
      .catch(function (err) {
        if (revision !== current) return;
        console.warn("OBF_FEED load error:", err);
        deliver(makeEmptySnapshot((err && err.message) || "Failed to reach local Upstox server."));
      })
      .finally(function () {
        if (revision !== current) return;
        busy = false;
        if (queued) schedule();
      });
  }

  feed.load = load;
  load();

  // Real-time SSE subscription to local server poll cycle & Upstox connection state
  if (!PEEK && typeof EventSource !== "undefined") {
    try {
      var es = new EventSource("/api/events?view=stage");
      var lastPoll = 0;
      var lastTickAt = 0;

      es.addEventListener("state", function (ev) {
        try {
          var st = JSON.parse(ev.data);
          var up = (st && (st.upstox || st.broker)) || null;
          const moved = up && up.lastTickAt && up.lastTickAt !== lastTickAt;
          if (moved) {
            lastTickAt = up.lastTickAt;
            feed.dataAt = Date.now();
          }
          if (st && st.lastPollAt && st.lastPollAt !== lastPoll) feed.dataAt = Date.now();
          var noData;
          if (up || st) {
            noData = st && (st.sourceMode === "UPSTOX_ERROR" || st.sourceMode === "UPSTOX_DISCONNECTED");
            feed.status = {
              state: up && up.tokenExpired
                ? "EXPIRED"
                : noData
                ? "NO DATA"
                : up && up.wsConnected
                ? "WS LIVE"
                : "LIVE",
              mode: up && up.wsConnected ? "ws" : "rest",
              tokenExpired: Boolean(up && up.tokenExpired),
            };
            if (typeof feed.onStatus === "function") feed.onStatus(feed.status);
          }
          if (st && st.lastPollAt && st.lastPollAt !== lastPoll) {
            const quiet = st.open === false && feed.data?.meta?.sessionLive === false &&
              !moved && !noData && feed.data?.meta?.status !== 'no_data';
            if (lastPoll !== 0 && (!quiet || Date.now() - lastReloadAt >= 300000)) {
              if (typeof document !== "undefined" && document.hidden) {
                staleWhileHidden = true;
              } else {
                schedule();
              }
            }
            lastPoll = st.lastPollAt;
          }
        } catch (e) {}
      });
      if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", function () {
          if (!document.hidden && staleWhileHidden) {
            staleWhileHidden = false;
            if (busy) queued = true; else load();
          }
        });
      }
      es.addEventListener("upstox", function (ev) {
        try {
          var u = JSON.parse(ev.data);
          if (u) {
            feed.status = {
              state: u.state === "auth_expired" ? "EXPIRED" : u.mode === "ws" && u.state === "connected" ? "WS LIVE" : "LIVE",
              mode: u.mode || "rest",
              tokenExpired: u.state === "auth_expired",
            };
            if (typeof feed.onStatus === "function") feed.onStatus(feed.status);
          }
        } catch (e) {}
      });
    } catch (e) {}
  }
  if (!PEEK && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', function (e) {
      if (!e.persisted) { es?.close(); clearInterval(poll); clearTimeout(nextRender); }
    });
  }
  var poll;
  if (!PEEK) poll = setInterval(function () {
    if (typeof document !== "undefined" && document.hidden) return;
    const closed = feed.data?.meta?.sessionLive === false && window.NSEMarketHours &&
      !window.NSEMarketHours.getMarketStatus(new Date()).open;
    if (Date.now() - lastReloadAt >= (closed ? 300000 : 30000)) load();
  }, 60000);
})();
