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

  var busy = false;
  function load(opts) {
    if (opts) {
      if (opts.sector !== undefined) feed.filter.sector = opts.sector;
      if (opts.side !== undefined) feed.filter.side = opts.side;
      if (opts.sort !== undefined) feed.filter.sort = opts.sort;
    }
    if (busy && !opts) return Promise.resolve();
    busy = true;
    var qs = "?sector=" + encodeURIComponent(feed.filter.sector) +
             "&side=" + encodeURIComponent(feed.filter.side) +
             "&sort=" + encodeURIComponent(feed.filter.sort);
    return fetch("/api/ob/live/snapshot" + qs, { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("Upstox snapshot failed (HTTP " + res.status + ")");
        return res.json();
      })
      .then(function (d) {
        if (!d || !Array.isArray(d.stocks) || !d.stocks.length) {
          var errMsg = (d && d.meta && d.meta.error) || "No live stocks returned by Upstox.";
          deliver(d && d.meta ? d : makeEmptySnapshot(errMsg));
          return;
        }
        deliver(d);
      })
      .catch(function (err) {
        console.warn("OBF_FEED load error:", err);
        deliver(makeEmptySnapshot((err && err.message) || "Failed to reach local Upstox server."));
      })
      .then(function () { busy = false; });
  }

  feed.load = load;
  load();

  // Real-time SSE subscription to local server poll cycle & Upstox connection state
  if (!PEEK && typeof EventSource !== "undefined") {
    try {
      var es = new EventSource("/api/events");
      var lastPoll = 0;
      var lastTickAt = 0;
      var lastReloadAt = 0;
      var staleWhileHidden = false;
      es.addEventListener("state", function (ev) {
        try {
          var st = JSON.parse(ev.data);
          var up = (st && (st.upstox || st.broker)) || null;
          if (up && up.lastTickAt && up.lastTickAt !== lastTickAt) {
            lastTickAt = up.lastTickAt;
            feed.dataAt = Date.now();
          }
          if (st && st.lastPollAt && st.lastPollAt !== lastPoll) feed.dataAt = Date.now();
          if (up || st) {
            var noData = st && (st.sourceMode === "UPSTOX_ERROR" || st.sourceMode === "UPSTOX_DISCONNECTED");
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
            var now = Date.now();
            if (lastPoll !== 0 && now - lastReloadAt >= 2500) {
              if (typeof document !== "undefined" && document.hidden) {
                staleWhileHidden = true;
              } else {
                lastReloadAt = now;
                load();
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
            lastReloadAt = Date.now();
            load();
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
  if (!PEEK) setInterval(function () {
    if (typeof document !== "undefined" && document.hidden) return;
    load();
  }, 60000);
})();
