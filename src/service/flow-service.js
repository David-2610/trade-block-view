'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { loadDotEnv, saveDotEnvKeyValues } = require('../config/env');
const { loadDefaultConfig } = require('../config/defaults');
const { getMarketStatus } = require('../market/hours');
const { UpstoxClient, normalizeBearerToken, decodeJwtClaims, isCashEquityInstrument } = require('../upstox/client');
const { getStockSector } = require('../upstox/sectors');
const { scoreAndRankUniverse, trailingRangePct } = require('../engine/flow');
const { locateActionableOB } = require('../engine/orderblocks');
const { scan, VolumeHistory } = require('../engine/scanner');
const { rankMovers, circuitSide } = require('../engine/movers');
const { compactIntradayPath } = require('../engine/intraday-path');
const { LivePathTracker, sessionDay, sessionLive, sessionCloseMs } = require('../engine/live-path');
const { tapeFlowStats } = require('../engine/tape-flow');
const { dailyOiSeries, stockOi } = require('../engine/oi-buildup');
const { QUIET_SEC, tradeAgeSec } = require('../engine/feed-health');
const {
  buildOrderBlockRealData,
  getDirectionalFlowMetrics,
  computeSetupScore,
  compareOrderBlockCandidates,
} = require('../engine/orderblock-ranking');
const { SignalEngine } = require('../engine/signals');
const { createOutcomeSeed, advanceOutcome, buildEdgeReport } = require('../engine/outcomes');
const { FlowStore } = require('../store/db');
const { createDashboardServer } = require('../server/server');
const { printDryRunSummary } = require('./dry-run-printer');

class TradeBlockViewService {
  constructor(options = {}) {
    const dataBaseDir = options.dbPath ? path.dirname(options.dbPath) : path.join(process.cwd(), 'data');
    this.envFile =
      options.envPath ||
      (options.dbPath ? path.join(dataBaseDir, '.env') : path.join(process.cwd(), '.env'));
    this.persistProcessEnv = !options.envPath && !options.dbPath;
    loadDotEnv(this.envFile);

    this.port = Number(options.port || process.env.PORT || 4600);
    this.dashboardUrl = `http://localhost:${this.port}`;
    this.dryRun = Boolean(options.dryRun);
    // clock for market-hours decisions (injectable for tests)
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this.store = new FlowStore(options.dbPath);
    this.volumeHistory = new VolumeHistory(this.store.db);
    const baseCfg = loadDefaultConfig();
    const savedCfg = this.store.getSavedSettings();
    this.config = { ...baseCfg, ...(savedCfg || {}) };

    this.upstox = new UpstoxClient(options.upstox);
    this.signals = new SignalEngine({ db: this.store });

    this.state = {
      sourceMode: this.upstox.isConnected() ? 'UPSTOX_CONNECTING' : 'UPSTOX_DISCONNECTED',
      authStatus: this.upstox.isConnected()
        ? 'CONNECTED'
        : this.upstox.isTokenExpired()
        ? 'TOKEN_EXPIRED'
        : 'NOT_CONNECTED',
      flowSource: 'UPSTOX_TAPE',
      oiLive: 0,
      lastError: null,
      lastPollAt: null,
      nextPollAt: null,
      pollCount: 0,
      orderflowMeta: { open: false, asof: null, sources: [], totalStocks: 0 },
      stocksBySymbol: new Map(),
      detailBySymbol: new Map(),
      flowBySymbol: {},
      obBySymbol: new Map(),
      topBull: [],
      topBear: [],
      allRanked: [],
      sectors: [],
    };

    this.broadcast = () => {};
    this.pollTimer = null;
    this.isPolling = false;
    this.upstoxTickTimer = null;
    this.pendingUpstoxTicks = {};
    this.pendingFutTicks = false;
    // today's real candles per stock, from live Upstox ticks + a once-a-day intraday backfill,
    // saved beside the database so a restart does not re-fetch the day
    this.livePaths = new LivePathTracker({ intervalMin: 1 }); // 1-minute tape; 3- and 5-minute views derive from it
    this.seedingLivePaths = false;
    this.seedRetryAt = 0;
    this.livePathsDir = path.join(
      options.dbPath ? path.dirname(options.dbPath) : path.join(process.cwd(), 'data'),
      'live-candles'
    );
    this.livePathsSavedAt = 0;
    this.loadLivePaths();
    // prior-session OI per futures contract (Upstox daily candles), fetched once per session
    this.futOiDir = path.join(path.dirname(this.livePathsDir), 'futures-oi');
    // week-by-week edge of each order-block rule (scripts/backtest-ob.js --trend), for /edge
    this.ruleTrendFile = path.join(path.dirname(this.livePathsDir), 'ob-rule-trend.json');
    this.ruleTrendRunAt = 0;
    this.ruleTrendRunning = false;
    this.futOi = { day: null, byKey: {}, at: {} };
    this.seedingFutOi = false;
    this.loadFuturesOi();
  }

  clearMarketData() {
    this.state.stocksBySymbol.clear();
    this.state.detailBySymbol.clear();
    this.state.obBySymbol.clear();
    this.state.flowBySymbol = {};
    this.state.topBull = [];
    this.state.topBear = [];
    this.state.allRanked = [];
    this.breadth = null; this.closedRank = null;
    this.state.sectors = [];
    this.state.oiLive = 0;
    this.state.orderflowMeta = {
      open: Boolean(getMarketStatus(new Date(this.now())).open),
      asof: null,
      sources: [],
      totalStocks: 0,
    };
  }

  async getUpstoxUniverseSymbols() {
    await this.upstox.ensureInstruments();
    const out = [];
    for (const entry of this.upstox.instrumentBySymbol.values()) {
      if (isCashEquityInstrument(entry, this.upstox.futuresBySymbol)) {
        out.push(entry.sym);
      }
    }
    return out.sort();
  }

  futOiFile(day = sessionDay(Date.now())) {
    return path.join(this.futOiDir, `${day}.json`);
  }

  loadFuturesOi() {
    const day = sessionDay(Date.now());
    if (this.futOi.day === day) return;
    this.futOi = { day, byKey: {}, at: {} };
    try {
      const file = this.futOiFile(day);
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && raw.day === day && raw.byKey) this.futOi = { day, byKey: raw.byKey, at: raw.at || {} };
      }
    } catch {
      // refetch
    }
  }

  saveFuturesOi() {
    try {
      fs.mkdirSync(this.futOiDir, { recursive: true });
      const file = this.futOiFile(this.futOi.day);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.futOi));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // keep it in memory
    }
  }

  /**
   * Daily OI history for each stock's near + next-month futures, so live OI can be compared with the
   * previous session's close. One request per contract (about 3 weeks of daily candles), once per
   * session, one at a time ~4 a second, never alongside the tape backfill; a 429 pauses for 2 minutes.
   * After the close it is fetched again (hourly) until the session's own official close OI appears.
   */
  async seedFuturesOi(symbols) {
    if (this.seedingFutOi || this.seedingLivePaths || !this.upstox.isConnected() || Date.now() < this.seedRetryAt) {
      return;
    }
    this.loadFuturesOi();
    const day = this.futOi.day;
    const from = new Date(Date.parse(`${day}T00:00:00Z`) - 21 * 86400000).toISOString().slice(0, 10);
    const now = Date.now();
    const closed = !sessionLive(now);
    const todo = [];
    for (const sym of symbols) {
      for (const f of this.upstox.activeFutures(sym, now)) {
        const s = this.futOi.byKey[f.key];
        const awaitingClose =
          closed && s && !s.some(r => r.d === day) && now - (this.futOi.at[f.key] || 0) > 3600000;
        if (!s || awaitingClose) todo.push(f.key);
      }
    }
    if (!todo.length) return;
    this.seedingFutOi = true;
    let n = 0;
    try {
      for (const key of todo) {
        try {
          const candles = await this.upstox.fetchDailyCandlesByKey(key, from, day);
          // the session's own close OI only counts once the session is over (never a partial day)
          this.futOi.byKey[key] = dailyOiSeries(candles || []).filter(r => closed || r.d !== day);
          this.futOi.at[key] = Date.now();
          if (++n % 25 === 0) this.saveFuturesOi();
        } catch (err) {
          if (err.status === 429 || err.status === 401) {
            this.seedRetryAt = Date.now() + 120000;
            break;
          }
        }
        await new Promise(r => setTimeout(r, 250));
      }
    } finally {
      this.seedingFutOi = false;
      if (n) {
        this.saveFuturesOi();
        if (!this.dryRun && this.state.stocksBySymbol.size > 0) {
          this.recomputeFromCurrentStocks();
          this.broadcast('state', this.getSseState());
        }
      }
    }
  }

  /**
   * Live OI change and build-up from each stock's futures (near + next month) when enabled.
   */
  applyLiveOi(stocks) {
    if (!this.config.includeFutures) {
      this.state.oiLive = 0;
      return 0;
    }
    this.loadFuturesOi();
    const now = Date.now();
    const day = this.futOi.day;
    let n = 0;
    for (const s of stocks) {
      const contracts = this.upstox.activeFutures(s.symbol, now);
      const live = contracts.length ? this.upstox.liveFuturesOi(s.symbol, now) : null;
      const v = stockOi({ contracts, seriesByKey: this.futOi.byKey, live, day, priceChgPct: s.chg_pct });
      if (v) {
        s.doi = v.oiChgPct;
        s.buildup = v.buildup;
        s.fut_oi = v.oi;
        s.fut_prev_oi = v.prevOi;
        s.fut_oi_kind = v.src;
        s.oi_src = 'UPSTOX_FUT';
        n++;
      } else {
        s.doi = null;
        s.buildup = null;
        s.fut_oi = null;
        s.fut_prev_oi = null;
        s.fut_oi_kind = null;
        s.oi_src = null;
      }
    }
    this.state.oiLive = n;
    return n;
  }

  livePathsFile(nowMs = Date.now()) {
    return path.join(this.livePathsDir, `${sessionDay(nowMs)}.json`);
  }

  loadLivePaths() {
    try {
      const file = this.livePathsFile();
      if (fs.existsSync(file)) this.livePaths.restore(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      // a corrupt or old file just means a fresh backfill
    }
  }

  /** Writes today's candles at most once a minute (and only when they changed). */
  saveLivePaths(force = false) {
    if (!this.livePaths.dirty || (!force && Date.now() - this.livePathsSavedAt < 60000)) return;
    try {
      fs.mkdirSync(this.livePathsDir, { recursive: true });
      const file = this.livePathsFile();
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.livePaths.toJSON()));
      fs.renameSync(`${file}.tmp`, file);
      this.livePaths.dirty = false;
      this.livePathsSavedAt = Date.now();
    } catch {
      // keep running from memory
    }
  }

  /**
   * Backfill / refresh the current session's 1-minute candles (see sessionDay: today while it trades,
   * else the last trading session) for every stock that needs it: never fetched this session, not
   * refreshed for 15 minutes while it trades (live ticks arrive with gaps), or not refreshed since the
   * close. One Upstox request each, one at a time about 4 a second, in the background. A rate limit
   * (429) stops the run and the next try waits 2 minutes.
   */
  async seedLivePaths(symbols) {
    if (this.seedingLivePaths || this.seedingFutOi || !this.upstox.isConnected() || Date.now() < this.seedRetryAt) {
      return;
    }
    const now = Date.now();
    const day = sessionDay(now);
    const todo = symbols.filter(s => this.livePaths.needsRefresh(s, now));
    if (!todo.length) return;
    this.seedingLivePaths = true;
    let seeded = 0;
    try {
      for (const sym of todo) {
        try {
          const candles = await this.upstox.fetchSessionCandles(sym, day, 'minutes', 1);
          this.livePaths.seed(sym, candles || [], now);
          seeded++;
        } catch (err) {
          if (err.status === 429 || err.status === 401) {
            this.seedRetryAt = Date.now() + 120000;
            break;
          }
          // anything else: leave this stock unseeded; a later run retries it
        }
        await new Promise(r => setTimeout(r, 250));
      }
    } finally {
      this.seedingLivePaths = false;
      this.saveLivePaths(true);
      if (seeded > 0 && !this.dryRun && this.state.stocksBySymbol.size > 0) {
        for (const s of this.state.stocksBySymbol.values()) {
          const live = this.livePaths.candles(s.symbol, Date.now(), 3);
          if (live.length >= 2) {
            const d = this.state.detailBySymbol.get(s.symbol) || { symbol: s.symbol };
            this.state.detailBySymbol.set(s.symbol, { ...d, candles: live, candle_min: 3, candleSource: 'UPSTOX_LIVE' });
          }
        }
        this.recomputeFromCurrentStocks();
        this.broadcast('state', this.getSseState());
      }
    }
  }

  enrichCardItem(stock, flow) {
    const obInfo =
      this.state.obBySymbol.get(stock.symbol) ||
      locateActionableOB(stock, this.state.detailBySymbol.get(stock.symbol), flow);
    this.state.obBySymbol.set(stock.symbol, obInfo);

    const detail = this.state.detailBySymbol.get(stock.symbol);
    const inferredBuildup =
      stock.buildup ||
      ((stock.chg_pct ?? 0) >= 0 && (stock.cvd ?? 0) >= 0
        ? 'LONG BUILD-UP'
        : (stock.chg_pct ?? 0) >= 0
        ? 'SHORT COVERING'
        : (stock.cvd ?? 0) < 0
        ? 'SHORT BUILD-UP'
        : 'LONG UNWINDING');

    return {
      symbol: stock.symbol,
      name: stock.name,
      sector: stock.sector || 'Other',
      upperLimit: stock.upperLimit,
      lowerLimit: stock.lowerLimit,
      turnover: stock.tv,
      volume: stock.sessionVolume,
      quoteVwap: stock.quoteVwap,
      tradedValue: stock.tradedValue,
      quoteDate: stock.quoteDate,
      quoteAt: stock.quoteAt,
      bookAt: stock.bookAt,
      book: stock.depth,
      sh: stock.sh,
      ltp: stock.ltp,
      prev: stock.prev,
      chgPct: stock.chg_pct,
      vwap: stock.vwap,
      poc: stock.poc,
      val: stock.val,
      vah: stock.vah,
      buyPct: stock.buy_pct,
      buyPctSource: stock.buy_pct_src || null,
      bookBuyPct: stock.book_buy_pct ?? null,
      cvd: stock.cvd,
      tv: stock.tv ?? null,
      buildup: String(inferredBuildup).toUpperCase(),
      doi: stock.doi ?? null,
      futOi: stock.fut_oi ?? null,
      futPrevOi: stock.fut_prev_oi ?? null,
      futOiKind: stock.fut_oi_kind || null,
      oiSrc: stock.oi_src || null,
      lastTradeAt: stock.ltt || null,
      imb: flow.imb,
      rupeeFlowCr: Number(flow.rupeeFlowCr.toFixed(2)),
      side: flow.side,
      agree: flow.agree,
      totalChecks: flow.n,
      score: flow.score,
      strengthScore: flow.strengthScore,
      rank: flow.rank,
      chgRank: flow.chgRank,
      tag: flow.tag,
      checks: flow.checks,
      primaryOB: obInfo.primaryOB,
      bestBullOB: obInfo.bestBullOB || null,
      bestBearOB: obInfo.bestBearOB || null,
      keyLevels: obInfo.keyLevels || {},
      levels: detail?.levels || stock.levels || [],
      profile: detail?.profile || null,
      referencePlan: obInfo.referencePlan,
      allOBs: obInfo.allOBs,
      summaryOB: stock.ob || null,
    };
  }

  getSseState() {
    const market = getMarketStatus();
    const upstoxStatus = this.upstox.getStatus();
    return {
      sourceMode: this.state.sourceMode,
      authStatus: this.state.authStatus,
      upstox: upstoxStatus,
      broker: upstoxStatus,
      lastError: this.state.lastError,
      lastPollAt: this.state.lastPollAt,
      nextPollAt: this.state.nextPollAt,
      pollCount: this.state.pollCount,
      market,
      alertsPaused: this.state.alertsPaused || null,
      orderflowMeta: this.state.orderflowMeta,
      alerts: this.store.listAlerts(50, true),
      config: this.config,
    };
  }

  getPublicState() {
    return {
      ...this.getSseState(),
      topBull: this.state.topBull,
      topBear: this.state.topBear,
      universe: this.state.allRanked,
      sectors: this.state.sectors,
    };
  }

  async getOrderBlockFunnelSnapshot({ sector = 'ALL', side = 'ALL', sort = 'MAX_GAINS', filters = {} } = {}) {
    const all = this.state.allRanked || [];
    const nowMs = Date.now();
    const nowIst = new Date(nowMs + 5.5 * 3600 * 1000);
    const hh = String(nowIst.getUTCHours()).padStart(2, '0');
    const mm = String(nowIst.getUTCMinutes()).padStart(2, '0');
    const ss = String(nowIst.getUTCSeconds()).padStart(2, '0');
    const nowMin = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes() + nowIst.getUTCSeconds() / 60;
    const sessionOpen = Boolean(getMarketStatus(new Date()).open);
    const elMinutes = sessionOpen ? Math.min(375, Math.max(3, Math.round(nowMin - (9 * 60 + 15)))) : 375;

    const normSector = String(sector || 'ALL').trim().toUpperCase();
    const normSide = String(side || 'ALL').toUpperCase();

    if (all.length === 0) {
      const errorMsg =
        this.state.lastError ||
        (!this.upstox.isConnected()
          ? 'Upstox is not connected. Add your Upstox token in Settings.'
          : 'No live market data available from Upstox.');
      return {
        meta: {
          generated_at_ist: new Date().toISOString(),
          quietSec: QUIET_SEC,
          universe: {
            total_stocks: 0,
            priced: 0,
            bullish: 0,
            bearish: 0,
            mosaic_cells: 0,
            real_charts: 0,
          },
          status: 'no_data',
          error: errorMsg,
          sourceMode: this.state.sourceMode,
          authStatus: this.state.authStatus,
          clock: `${hh}:${mm}:${ss}`,
          el: elMinutes,
          open: '09:15',
          close: '15:30',
          filter: { sector: normSector, side: normSide, sort },
          counts: { all: 0, bull: 0, bear: 0, universeTotal: 0 },
          allSectors: [],
          flowAsof: null,
          flowSource: 'UPSTOX_TAPE',
          oiLive: 0,
          realLanes: 0,
          session: sessionDay(nowMs),
          sessionLive: sessionLive(nowMs),
        },
        sectors: [],
        stocks: [],
      };
    }

    // Aggregate breadth once per ranked batch, shared across all scanner views.
    let allSectors, advances, declines;
    if (Object.isFrozen(all) && this.breadth?.source === all) {
      ({ allSectors, advances, declines } = this.breadth);
    } else {
      const secStatsMap = new Map();
      advances = 0; declines = 0;
      for (const c of all) {
        const sec = String(c.sector || 'OTHER').toUpperCase();
        if (!secStatsMap.has(sec)) {
          secStatsMap.set(sec, { sec, sumChg: 0, adv: 0, n: 0 });
        }
        const st = secStatsMap.get(sec);
        const chg = Number(c.chgPct || 0);
        if (chg > 0) advances++; else if (chg < 0) declines++;
        st.sumChg += chg;
        if (chg > 0 || (chg === 0 && c.side !== 'BEAR')) st.adv += 1;
        st.n += 1;
      }

      allSectors = [...secStatsMap.values()]
        .map(s => ({
          sec: s.sec,
          chg: Number((s.sumChg / Math.max(1, s.n)).toFixed(2)),
          adv: s.adv,
          n: s.n,
        }))
        .sort((a, b) => b.chg - a.chg);

      this.breadth = { source: all, allSectors, advances, declines };
    }
    const sectorFiltered =
      normSector && normSector !== 'ALL'
        ? all.filter(c => String(c.sector || 'OTHER').toUpperCase() === normSector)
        : all;

    const day = sessionDay(nowMs);
    const baseline = sort === 'RVOL' ? this.volumeHistory.averages(day, nowMs, sessionOpen) : null;
    const closedKey = !sessionOpen && Object.isFrozen(all) && JSON.stringify([day, normSector, sort, filters]);
    const cached = closedKey && this.closedRank?.key === closedKey && this.closedRank.source === all
      ? this.closedRank : null;
    const scanned = cached?.scanned || scan(sectorFiltered, filters, sort, day, nowMs, sessionOpen, baseline);
    const rawBulls = cached ? cached.bulls.slice() : [], cappedBulls = cached?.cappedBulls || [];
    const rawBears = cached ? cached.bears.slice() : [], cappedBears = cached?.cappedBears || [];
    const limits = cached?.limits || [];
    if (!cached) {
      for (const c of scanned.rows) {
        const chg = Number(c.chgPct || 0);
        const isBull = chg > 0 || (chg === 0 && c.side !== 'BEAR');
        const band = circuitSide(c);
        if (band) {
          limits.push({ symbol: c.symbol, change: c.chgPct, band });
          (isBull ? cappedBulls : cappedBears).push(c);
        } else (isBull ? rawBulls : rawBears).push(c);
      }
    }

    const counts = {
      all: scanned.rows.length,
      bull: rawBulls.length + cappedBulls.length,
      bear: rawBears.length + cappedBears.length,
      universeTotal: all.length,
    };

    if (!cached) {
      for (const active of [rawBulls, rawBears]) {
        const bull = active === rawBulls;
        const compare = (a, b) => compareOrderBlockCandidates(a, b, bull, sort);
        if (sort === 'MAX_GAINS') rankMovers(active, bull, compare);
        else active.sort(scanned.compare || compare);
      }
      this.closedRank = closedKey ? {
        source: all, key: closedKey, scanned, bulls: rawBulls.slice(), bears: rawBears.slice(), cappedBulls, cappedBears, limits,
      } : null;
      limits.sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
    }

    const maxContendersPerSide = Math.min(28, rawBulls.length);
    const maxBearContenders = Math.min(28, rawBears.length);
    // Keep circuit names in market breadth and search, outside the chart shortlist.
    rawBulls.push(...cappedBulls);
    rawBears.push(...cappedBears);

    const topBullSyms = normSide === "BEAR" ? [] : rawBulls.slice(0, maxContendersPerSide).map(c => c.symbol);
    const topBearSyms = normSide === "BULL" ? [] : rawBears.slice(0, maxBearContenders).map(c => c.symbol);
    const chartSymbols = [];
    const maxLen = Math.max(topBullSyms.length, topBearSyms.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < topBullSyms.length) chartSymbols.push(topBullSyms[i]);
      if (i < topBearSyms.length) chartSymbols.push(topBearSyms[i]);
    }

    const candleMap = new Map();
    const needFetch = [];
    for (const sym of chartSymbols) {
      const bars = this.livePaths.isSeeded(sym, nowMs) ? this.livePaths.candles(sym, nowMs, 5) : [];
      if (bars.length >= 2) {
        candleMap.set(sym, bars.map(t => ({ ts: t[0] * 1000, o: t[1], h: t[2], l: t[3], c: t[4], v: t[5] })));
      } else needFetch.push(sym);
    }
    if (this.upstox.isConnected() && needFetch.length > 0) {
      const fetched = await this.upstox.fetchOneDayCandlesBatch(needFetch, 5, { concurrency: 4, ttlMs: 45000 });
      for (const [sym, bars] of fetched) candleMap.set(sym, bars);
    }

    const marketOpenNow = sessionOpen;
    const formatStock = (c, idx, total, isBull) => {
      const ltp = Number(c.ltp || 100);
      const chg = Number(c.chgPct || 0);

      const prev = Number(c.prev || ltp / (1 + chg / 100));
      const cp = Number((ltp - prev).toFixed(2));
      const frac = total > 1 ? idx / (total - 1) : 0;
      const p = isBull
        ? Number((0.999 - frac * 0.495).toFixed(4))
        : Number((0.001 + frac * 0.495).toFixed(4));

      const w = Number(Math.max(0.55, Math.min(4.2, 0.7 + Math.abs(Number(c.rupeeFlowCr || 1)) / 22)).toFixed(3));
      const maxTop = isBull ? maxContendersPerSide : maxBearContenders;
      const isTop = idx < maxTop;

      const dirFlow = getDirectionalFlowMetrics(c, isBull);
      const inst = this.upstox.instrumentBySymbol.get(c.symbol);
      const item = {
        s: c.symbol,
        n: c.name || c.symbol,
        et: inst?.exchangeToken || null,
        isin: inst?.isin || null,
        sec: String(c.sector || 'OTHER').toUpperCase(),
        g: isBull ? 'bull' : 'bear',
        c: Number(chg.toFixed(2)),
        cp,
        p,
        o: Number(prev.toFixed(2)),
        l: Number(ltp.toFixed(2)),
        top: isTop,
        ...(c.sortValue != null ? { metric: c.sortValue } : {}),
        ...(c.liquidity.estimated && (sort === 'VALUE' || filters.value) ? { estimated: true } : {}),
        fo: true,
        w,
        bu: c.buildup || (isBull ? 'LONG BUILD-UP' : 'SHORT BUILD-UP'),
        flowSide: c.side || (isBull ? 'BULL' : 'BEAR'),
        flowAgree: dirFlow.agreeInDir,
        flowTotal: dirFlow.total,
        flowCr: Number(c.rupeeFlowCr || 0),
        strengthScore: dirFlow.strengthInDir,
        setupScore: computeSetupScore(c, isBull),
        obStr: Number(
          (isBull ? c.bestBullOB?.str || c.primaryOB?.str : c.bestBearOB?.str || c.primaryOB?.str) || 1.5
        ),
      };

      const lanePath = compactIntradayPath(this.livePaths.candles(c.symbol, nowMs, 3), c.prev || prev, 3, {
        day,
      });
      if (lanePath) item.q = lanePath;

      const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
      item.f = {
        vw: num(c.vwap),
        poc: num(c.poc),
        bp: num(c.buyPct),
        oi: num(c.doi),
        oiN: num(c.futOi),
        oiP: num(c.futPrevOi),
        oiK: c.futOiKind || null,
        imb: num(c.imb),
        cvd: num(c.cvd),
        la: tradeAgeSec(c.lastTradeAt, nowMs, marketOpenNow),
      };

      if (isTop && candleMap.has(c.symbol)) {
        const quoteDate = this.state.stocksBySymbol.get(c.symbol)?.quoteDate || '';
        const realX = buildOrderBlockRealData(candleMap.get(c.symbol), {
          isBull,
          ltp,
          prevClose: prev,
          quoteDate,
        });
        if (realX) {
          item.x = realX;
          const ag = this.upstox.aggressor?.profile?.(c.symbol, { bins: 48 });
          if (ag) item.x.a = ag;
        }
      }

      return item;
    };

    const bullItems = normSide === "BEAR" ? [] : rawBulls.map((c, i) => formatStock(c, i, rawBulls.length, true));
    const bearItems = normSide === "BULL" ? [] : rawBears.map((c, i) => formatStock(c, i, rawBears.length, false));
    const stocksOut = [...bullItems, ...bearItems];

    const activeSecNames = new Set(stocksOut.map(s => s.sec));
    const activeSectors = allSectors.filter(s => activeSecNames.has(s.sec));

    return {
      meta: {
        generated_at_ist: new Date().toISOString(),
        quietSec: QUIET_SEC,
        universe: {
          total_stocks: stocksOut.length,
          priced: stocksOut.length,
          bullish: bullItems.length,
          bearish: bearItems.length,
          mosaic_cells: stocksOut.filter(s => s.top).length,
          real_charts: candleMap.size,
        },
        status: stocksOut.length ? 'live' : 'no_matches',
        error: stocksOut.length ? null : sort === 'RVOL'
          ? 'No matching RVOL history. At least three prior sessions at this time are needed.'
          : 'No stocks match this sector, side and scanner. Adjust the ranges or reset filters.',
        scanner: { matches: stocksOut.length, missing: scanned.missing, stale: scanned.stale,
          advances, declines,
          estimated: scanned.rows.filter(r => r.liquidity.estimated).length },
        sourceMode: this.state.sourceMode,
        authStatus: this.state.authStatus,
        clock: `${hh}:${mm}:${ss}`,
        el: elMinutes,
        open: '09:15',
        close: '15:30',
        filter: { sector: normSector, side: normSide, sort },
        counts,
        allSectors,
        flowAsof: this.state.orderflowMeta?.asof ? this.state.orderflowMeta.asof * 1000 : null,
        flowSource: 'UPSTOX_TAPE',
        oiLive: this.state.oiLive || 0,
        realLanes: stocksOut.filter(s => s.q).length,
        session: sessionDay(nowMs),
        sessionLive: sessionLive(nowMs),
      },
      sectors: activeSectors.length ? activeSectors : allSectors,
      limits: limits.filter(r => normSide === "ALL" || (r.band === "upper" ? "BULL" : "BEAR") === normSide),
      stocks: stocksOut,
    };
  }

  async getStockDetail(symbol) {
    const sym = symbol.toUpperCase();
    const stock = this.state.stocksBySymbol.get(sym);
    if (!stock) return null;

    let detail = this.state.detailBySymbol.get(sym);
    if (this.upstox.isConnected()) {
      try {
        const upCandles = await this.upstox.fetchIntradayCandles(sym, 'minutes', 3);
        if (Array.isArray(upCandles) && upCandles.length > 0) {
          detail = { ...(detail || { symbol: sym }), candles: upCandles, candle_min: 3 };
          this.state.detailBySymbol.set(sym, detail);
        }
      } catch {
        // fallback to existing detail
      }
    }

    const flow = this.state.flowBySymbol[sym];
    const obInfo = locateActionableOB(stock, detail, flow);
    this.state.obBySymbol.set(sym, obInfo);

    return {
      symbol: sym,
      stock,
      detail: detail || null,
      candleMin: detail?.candle_min || 3,
      candles: detail?.candles || [],
      profile: detail?.profile || null,
      levels: detail?.levels || stock.levels || [],
      depth: detail?.depth || stock.depth || null,
      flow,
      obInfo,
    };
  }

  async runPollCycle() {
    if (this.isPolling) return { skipped: true };
    this.isPolling = true;

    try {
      const intervalMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
      if (!this.upstox.isConnected()) {
        this.clearMarketData();
        this.state.sourceMode = 'UPSTOX_DISCONNECTED';
        this.state.authStatus = this.upstox.isTokenExpired()
          ? 'TOKEN_EXPIRED'
          : this.upstox.authFailed
          ? 'AUTH_ERROR'
          : 'NOT_CONNECTED';
        this.state.lastError =
          this.upstox.lastError || 'Upstox is not connected. Add your Upstox token in Settings.';
        this.state.lastPollAt = Date.now();
        this.state.nextPollAt = Date.now() + intervalMs;
        this.broadcast('state', this.getSseState());
        return { ok: false, sourceMode: this.state.sourceMode, error: this.state.lastError };
      }

      let stocks = [];
      let quotes = {};
      try {
        const universeSymbols = await this.getUpstoxUniverseSymbols();
        if (!universeSymbols.length) {
          throw new Error('Upstox instrument list has no active NSE cash equity symbols');
        }
        quotes = await this.upstox.fetchQuotes(universeSymbols);
        const rawStocks = [];
        for (const sym of universeSymbols) {
          const q = quotes[sym];
          if (!q || !(q.ltp > 0)) continue;
          const inst = this.upstox.instrumentBySymbol.get(sym);
          rawStocks.push({
            symbol: sym,
            name: inst?.name || sym,
            sector: getStockSector(sym),
            ltp: q.ltp,
            prev: q.prev,
            chg_pct: q.chg_pct,
            open: q.open,
            high: q.high,
            low: q.low,
            upperLimit: q.upperLimit,
            lowerLimit: q.lowerLimit,
            volume: q.volume,
            vwap: q.vwap,
            vwap_src: q.vwap > 0 ? 'LIVE_QUOTE' : null,
            oi: q.oi,
            tbq: q.tbq,
            tsq: q.tsq,
            book_buy_pct: q.book_buy_pct,
            buy_pct: q.aggr_buy_pct ?? null,
            buy_pct_src:
              q.aggr_buy_pct !== undefined && q.aggr_buy_pct !== null ? 'UPSTOX_AGGRESSOR' : null,
            imb: q.imb,
            depth: q.depth,
            tv: q.volume > 0 && q.ltp > 0 ? Math.round(q.volume * q.ltp) : null,
            ltt: q.ltt || null,
            quoteDate: q.lastTradeDate || '',
          });
        }
        const tradedStocks = rawStocks.filter(s => s.volume > 0);
        stocks = tradedStocks.length > 0 ? tradedStocks : rawStocks;
        if (stocks.length === 0) {
          throw new Error('Upstox returned no live stock quotes');
        }
      } catch (err) {
        this.clearMarketData();
        if (err.status === 401) this.upstox.stopWebSocket();
        this.upstox.lastError = err.message;
        this.state.sourceMode = 'UPSTOX_ERROR';
        this.state.authStatus = err.status === 401 ? 'AUTH_ERROR' : 'API_ERROR';
        this.state.lastError = err.message || 'Upstox API request failed';
        this.state.lastPollAt = Date.now();
        this.state.nextPollAt = Date.now() + intervalMs;
        this.broadcast('state', this.getSseState());
        return { ok: false, sourceMode: this.state.sourceMode, error: this.state.lastError };
      }

      const marketOpen = Boolean(getMarketStatus(new Date(this.now())).open);
      this.state.sourceMode = 'UPSTOX_LIVE';
      this.state.authStatus = 'AUTHENTICATED';
      this.state.lastError = null;
      this.state.orderflowMeta = {
        open: marketOpen,
        asof: Math.floor(Date.now() / 1000),
        sources: ['Upstox API'],
        totalStocks: stocks.length,
      };

      this.state.stocksBySymbol.clear();
      this.state.detailBySymbol.clear();
      for (const s of stocks) {
        this.state.stocksBySymbol.set(s.symbol, s);
      }

      this.mergeUpstoxTicks(quotes);
      const sampleAt = Date.now();
      try {
        this.volumeHistory.record(stocks, sessionDay(sampleAt), sampleAt, sessionLive(sampleAt));
      } catch (error) { console.warn('Volume sample unavailable', error.message); }

      if (!this.dryRun && !this.upstox.wsConnected) {
        // Subscribe top 2,000 most active cash stocks by rupee turnover (Upstox full-mode WS cap)
        const wsSyms = stocks
          .slice()
          .sort((a, b) => (b.tv || 0) - (a.tv || 0))
          .slice(0, 2000)
          .map(s => s.symbol);
        this.ensureUpstoxWebSocket(wsSyms).catch(() => {});
      }

      if (!this.dryRun) {
        // Backfill 1-min intraday candles for top 40 movers per side (80 stocks) to respect Upstox's 2,000 req / 30 min limit
        const bullSyms = stocks
          .filter(s => Number(s.chg_pct || 0) >= 0)
          .sort((a, b) => Math.abs(b.chg_pct || 0) - Math.abs(a.chg_pct || 0))
          .slice(0, 40)
          .map(s => s.symbol);
        const bearSyms = stocks
          .filter(s => Number(s.chg_pct || 0) < 0)
          .sort((a, b) => Math.abs(b.chg_pct || 0) - Math.abs(a.chg_pct || 0))
          .slice(0, 40)
          .map(s => s.symbol);
        const syms = [];
        for (let i = 0; i < Math.max(bullSyms.length, bearSyms.length); i++) {
          if (i < bullSyms.length) syms.push(bullSyms[i]);
          if (i < bearSyms.length) syms.push(bearSyms[i]);
        }
        this.seedLivePaths(syms).catch(() => {});
      }
      this.saveLivePaths();

      for (const s of stocks) {
        const live = this.livePaths.candles(s.symbol, Date.now(), 3);
        if (live.length >= 2) {
          const d = this.state.detailBySymbol.get(s.symbol) || { symbol: s.symbol };
          this.state.detailBySymbol.set(s.symbol, { ...d, candles: live, candle_min: 3, candleSource: 'UPSTOX_LIVE' });
        }
      }

      this.applyTapeFlow(stocks);
      this.applyLiveOi(stocks);
      const ranked = scoreAndRankUniverse(stocks, this.buildScoreOptions());
      this.state.flowBySymbol = ranked.bySymbol;
      this.state.sectors = ranked.sectors;

      this.state.obBySymbol.clear();
      const topCandidates = [];

      const topBullCards = ranked.topBull.map(({ stock, flow }) => {
        const card = this.enrichCardItem(stock, flow);
        topCandidates.push({ stock, flow, obInfo: this.state.obBySymbol.get(stock.symbol) });
        return card;
      });

      const topBearCards = ranked.topBear.map(({ stock, flow }) => {
        const card = this.enrichCardItem(stock, flow);
        topCandidates.push({ stock, flow, obInfo: this.state.obBySymbol.get(stock.symbol) });
        return card;
      });

      this.state.topBull = topBullCards;
      this.state.topBear = topBearCards;
      this.state.allRanked = Object.freeze(ranked.rankedStocks.map(({ stock, flow }) => this.enrichCardItem(stock, flow)));
      this.state.lastPollAt = Date.now();
      this.state.nextPollAt = Date.now() + intervalMs;
      this.state.pollCount += 1;

      // Live alerts only while NSE is open
      const alertsAllowed = marketOpen;
      this.state.alertsPaused = alertsAllowed ? null : 'MARKET_CLOSED';

      if (marketOpen) {
        try {
          this.recordFlowSnapshot(stocks);
        } catch (err) {
          this.state.lastSnapshotError = err.message;
        }
      }

      const newAlerts = alertsAllowed
        ? this.signals.evaluatePoll(
            {
              candidates: topCandidates,
              bySymbol: this.state.flowBySymbol,
              stocksBySymbol: this.state.stocksBySymbol,
              obBySymbol: this.state.obBySymbol,
            },
            this.config,
            Date.now()
          )
        : [];

      const savedAlerts = [];
      for (const alert of newAlerts) {
        alert.sector = alert.sector || this.state.stocksBySymbol.get(alert.symbol)?.sector || null;
        alert.sourceMode = this.state.sourceMode;
        const id = this.store.insertAlert(alert);
        const stored = { ...alert, id, reviewed: false };
        savedAlerts.push(stored);

        if (marketOpen) {
          const seed = createOutcomeSeed(id, alert, this.state.sourceMode);
          if (seed) this.store.insertOutcome(seed);
        }

        if (!this.dryRun) {
          this.broadcast('alert', stored);
        }
      }

      try {
        this.updateAlertOutcomes();
      } catch (err) {
        this.state.lastOutcomeError = err.message;
      }

      this.broadcast('state', this.getSseState());
      return {
        ok: true,
        sourceMode: this.state.sourceMode,
        alertsTriggered: savedAlerts.length,
        alerts: savedAlerts,
      };
    } finally {
      this.isPolling = false;
    }
  }

  recordFlowSnapshot(stocks = []) {
    const ts = this.now();
    const round = (v, d = 2) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(d)) : null);
    const rows = [];
    for (const s of stocks) {
      const f = this.state.flowBySymbol?.[s.symbol];
      if (!f) continue;
      rows.push([
        s.symbol,
        round(s.ltp),
        round(s.chg_pct),
        round(s.vwap),
        round(s.buy_pct, 1),
        f.side || null,
        f.agree ?? null,
        f.n ?? null,
        f.strengthScore ?? null,
        round(f.rupeeFlowCr),
        round(f.imb, 1),
      ]);
    }
    if (!rows.length) return;
    const sessionDate = new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    this.store.insertFlowSnapshot(ts, sessionDate, rows);
  }

  updateConfig(partial) {
    const clean = {};
    if (partial.topN !== undefined) clean.topN = Math.max(1, Math.min(15, Number(partial.topN)));
    if (partial.pollIntervalSec !== undefined) {
      clean.pollIntervalSec = Math.max(15, Math.min(300, Number(partial.pollIntervalSec)));
    }
    if (partial.pollAlways !== undefined) clean.pollAlways = Boolean(partial.pollAlways);
    if (partial.minAgree !== undefined) clean.minAgree = Math.max(1, Math.min(5, Number(partial.minAgree)));
    if (partial.confirmPolls !== undefined) clean.confirmPolls = Math.max(1, Math.min(5, Number(partial.confirmPolls)));
    if (partial.obProximityPct !== undefined) {
      clean.obProximityPct = Math.max(0.05, Math.min(5, Number(partial.obProximityPct)));
    }
    if (partial.cooldownMinutes !== undefined) {
      clean.cooldownMinutes = Math.max(1, Math.min(240, Number(partial.cooldownMinutes)));
    }
    if (partial.minPrice !== undefined) clean.minPrice = Math.max(0, Number(partial.minPrice));
    if (Array.isArray(partial.sectors)) clean.sectors = partial.sectors.map(s => String(s).trim()).filter(Boolean);
    if (Array.isArray(partial.watchlist)) {
      clean.watchlist = partial.watchlist.map(s => String(s).trim().toUpperCase()).filter(Boolean);
    }
    if (Array.isArray(partial.ignoreSymbols)) {
      clean.ignoreSymbols = partial.ignoreSymbols.map(s => String(s).trim().toUpperCase()).filter(Boolean);
    }
    if (partial.soundOnInZone !== undefined) clean.soundOnInZone = Boolean(partial.soundOnInZone);
    if (partial.soundOnApproach !== undefined) clean.soundOnApproach = Boolean(partial.soundOnApproach);

    this.config = { ...this.config, ...clean };
    this.store.saveSettings(this.config);
    if (this.pollTimer && clean.pollIntervalSec !== undefined) {
      this.startPollLoop();
    }
    this.broadcast('state', this.getSseState());
    return this.config;
  }

  startPollLoop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const intervalMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
    this.state.nextPollAt = Date.now() + intervalMs;
    this.pollTimer = setInterval(async () => {
      this.maybeRefreshRuleTrend();
      const mkt = getMarketStatus();
      const pollAlways =
        this.config.pollAlways !== false ||
        String(process.env.POLL_ALWAYS || '').toLowerCase() === 'true';
      if (mkt.open || pollAlways) {
        await this.runPollCycle();
      } else {
        this.state.nextPollAt = Date.now() + intervalMs;
      }
    }, intervalMs);
  }

  mergeUpstoxTicks(ticks = {}) {
    let updated = 0;
    for (const [sym, q] of Object.entries(ticks)) {
      const s = this.state.stocksBySymbol.get(sym);
      if (!s || !q || !q.ltp) continue;
      s.quoteAt = Date.now();
      if (q.depth) s.bookAt = s.quoteAt;
      if (q.volume != null && Number.isFinite(+q.volume)) {
        s.sessionVolume = +q.volume;
        s.quoteVwap = q.vwap > 0 ? +q.vwap : null;
        s.tradedValue = q.tradedValue ?? null;
      }
      if (q.ltp > 0) s.ltp = q.ltp;
      if (q.prev > 0) s.prev = q.prev;
      if (q.chg_pct !== undefined) s.chg_pct = q.chg_pct;
      else if (s.prev > 0) s.chg_pct = Number((((s.ltp - s.prev) / s.prev) * 100).toFixed(2));
      if (q.vwap > 0) {
        s.vwap = q.vwap;
        s.vwap_src = 'LIVE_QUOTE';
      } else if (q.ltp > 0 && s.vwap_src !== 'LIVE_QUOTE') {
        s.vwap = null;
      }
      const aggr = this.upstox.aggressor?.get(sym);
      if (aggr?.reliable) {
        s.buy_pct = aggr.buyPct;
        s.buy_pct_src = 'UPSTOX_AGGRESSOR';
        s.aggr_coverage_pct = aggr.coveragePct;
      } else if (q.aggr_buy_pct !== null && q.aggr_buy_pct !== undefined) {
        s.buy_pct = q.aggr_buy_pct;
        s.buy_pct_src = 'UPSTOX_AGGRESSOR';
      }
      if (q.book_buy_pct !== null && q.book_buy_pct !== undefined) s.book_buy_pct = q.book_buy_pct;
      if (q.imb !== null && q.imb !== undefined) s.imb = q.imb;
      if (q.oi > 0) s.oi = q.oi;
      if (q.depth) {
        s.depth = q.tbq || q.tsq ? { ...q.depth, tbq: q.tbq, tsq: q.tsq } : q.depth;
      } else if (q.tbq > 0 || q.tsq > 0) {
        s.depth = { ...(s.depth || {}), tbq: q.tbq, tsq: q.tsq };
      }
      if (q.volume > 0) {
        s.volume = q.volume;
        if (s.ltp > 0) s.tv = Math.round(q.volume * s.ltp);
      }
      if (q.ltt > 0) s.ltt = Math.max(Number(s.ltt) || 0, q.ltt);
      if (q.lastTradeDate) s.quoteDate = q.lastTradeDate;
      else if (q.ltt > 0) s.quoteDate = new Date(+q.ltt + 19800000).toISOString().slice(0, 10);
      updated++;
    }
    return updated;
  }

  /**
   * Advances every still-TRACKING alert outcome with the latest candles + LTP.
   * Runs each poll; finalizes rows once their session has closed.
   */
  updateAlertOutcomes(nowMs = Date.now()) {
    const open = this.store.listTrackingOutcomes();
    if (!open.length) return 0;
    const isLiveData = this.state.sourceMode === 'UPSTOX_LIVE';
    const pollMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
    let changed = 0;
    for (const row of open) {
      const detail = this.state.detailBySymbol.get(row.symbol);
      const stock = this.state.stocksBySymbol.get(row.symbol);
      const next = advanceOutcome(row, {
        candles: isLiveData ? detail?.candles : [],
        candleMin: detail?.candle_min || 3,
        ltp: isLiveData ? stock?.ltp : null,
        nowMs,
        lateToleranceMs: Math.max(150000, pollMs * 2.5),
      });
      if (JSON.stringify(next) !== JSON.stringify(row)) {
        this.store.updateOutcome(next);
        changed++;
      }
    }
    return changed;
  }

  getObRuleTrend() {
    try {
      return JSON.parse(fs.readFileSync(this.ruleTrendFile, 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * Once a session has closed and Upstox has its candles (20 minutes after 15:30), re-run the
   * order-block backtest so /edge charts every rule up to that session.
   */
  maybeRefreshRuleTrend(now = Date.now()) {
    if (this.ruleTrendRunning || this.dryRun || !this.upstox?.isConnected?.()) return false;
    if (sessionLive(now)) return false;
    const day = sessionDay(now);
    if (now < sessionCloseMs(day) + 20 * 60000) return false;
    const cur = this.getObRuleTrend();
    if (cur && cur.to >= day) return false;
    if (now - this.ruleTrendRunAt < 2 * 3600 * 1000) return false;
    this.ruleTrendRunAt = now;
    this.ruleTrendRunning = true;
    const root = path.join(__dirname, '..', '..');
    const args = ['--env-file-if-exists=.env', 'scripts/backtest-ob.js', '--days', '90', '--trend', this.ruleTrendFile, '--quiet'];
    const timeout = 15 * 60000;
    execFile(process.execPath, args, { cwd: root, timeout, maxBuffer: 16 << 20 }, (err, _stdout, stderr) => {
      this.ruleTrendRunning = false;
      if (err) console.warn(`[rule-trend] ${TradeBlockViewService.ruleTrendFailure(err, stderr, timeout)}`);
      else {
        const note = TradeBlockViewService.lastLine(stderr);
        console.log(`[rule-trend] refreshed through ${this.getObRuleTrend()?.to || '?'}${note ? ` (${note})` : ''}`);
      }
    });
    return true;
  }

  static lastLine(text) {
    return String(text || '').trim().split('\n').pop().trim();
  }

  /** Why the refresh child failed: timed out, or its exit code and last stderr line (not the command line). */
  static ruleTrendFailure(err, stderr, timeoutMs) {
    const why = err.killed ? `timed out after ${Math.round(timeoutMs / 60000)} min` : `exit ${err.code ?? err.signal ?? '?'}`;
    const detail = TradeBlockViewService.lastLine(stderr) || String(err.message || '').split('\n')[0];
    return `refresh failed (${why}): ${detail}`;
  }

  getEdgeReport({ days = 30 } = {}) {
    const d = Math.max(1, Math.min(365, Number(days) || 30));
    const rows = this.store.listOutcomeRows(Date.now() - d * 86400000);
    return {
      days: d,
      generatedAt: Date.now(),
      ...buildEdgeReport(rows, { inSession: ms => Boolean(getMarketStatus(new Date(ms)).open) }),
      recent: rows.slice(0, 60),
    };
  }

  /**
   * Scoring options = terminal config + each stock's own volatility unit
   * (avg 3m candle range % over the trailing 14 candles) for VWAP normalization.
   */
  buildScoreOptions() {
    const volPctBySymbol = {};
    for (const [sym, detail] of this.state.detailBySymbol) {
      const v = trailingRangePct(detail?.candles, 14);
      if (v) volPctBySymbol[sym] = v;
    }
    return { ...this.config, volPctBySymbol };
  }

  /**
   * Compute POC, CVD, VWAP fallback and buy % from each stock's live 1-minute Upstox tape
   * (src/engine/tape-flow.js). Cached per stock until its tape changes.
   */
  applyTapeFlow(stocks) {
    const now = Date.now();
    this.state.flowSource = 'UPSTOX_TAPE';
    this.tapeFlowCache = this.tapeFlowCache || new Map();
    let n = 0;
    for (const s of stocks) {
      const candles = this.livePaths.candles(s.symbol, now, 1);
      if (candles.length < 5) continue;
      const last = candles[candles.length - 1];
      const key = `${candles.length}:${last[4]}:${last[5]}`;
      let hit = this.tapeFlowCache.get(s.symbol);
      if (!hit || hit.key !== key) {
        const v = tapeFlowStats(candles);
        if (!v) continue;
        hit = { key, v };
        this.tapeFlowCache.set(s.symbol, hit);
      }
      const v = hit.v;
      s.poc = v.poc;
      if (!(s.vwap > 0) && v.vwap > 0) s.vwap = v.vwap;
      s.cvd = v.cvd;
      if (!(Number(s.volume) >= v.volume)) s.volume = v.volume;
      if (s.buy_pct_src !== 'UPSTOX_AGGRESSOR' && v.buyPct !== null) {
        s.buy_pct = v.buyPct;
        s.buy_pct_src = 'UPSTOX_TAPE';
      }
      s.flow_src = 'UPSTOX_TAPE';
      n++;
    }
    return n;
  }

  recomputeFromCurrentStocks() {
    const stocks = [...this.state.stocksBySymbol.values()];
    if (stocks.length === 0) return;
    this.applyTapeFlow(stocks);
    this.applyLiveOi(stocks);
    const ranked = scoreAndRankUniverse(stocks, this.buildScoreOptions());
    this.state.flowBySymbol = ranked.bySymbol;
    this.state.sectors = ranked.sectors;
    this.state.topBull = ranked.topBull.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.topBear = ranked.topBear.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.allRanked = Object.freeze(ranked.rankedStocks.map(({ stock, flow }) => this.enrichCardItem(stock, flow)));
    this.state.lastPollAt = Date.now();
  }

  async ensureUpstoxWebSocket(symbols) {
    if (!this.upstox.isConnected()) return false;
    const syms = symbols || [...this.state.stocksBySymbol.keys()];
    if (syms.length === 0) return false;

    return this.upstox.startWebSocket(syms, (ticks, marketStatus, extra) => {
      if (extra?.futures) this.pendingFutTicks = true;
      const now = Date.now();
      for (const [sym, q] of Object.entries(ticks)) this.livePaths.tick(sym, q?.ltp, now, q?.volume);
      Object.assign(this.pendingUpstoxTicks, ticks);
      if (this.upstoxTickTimer) return;
      this.upstoxTickTimer = setTimeout(() => {
        this.upstoxTickTimer = null;
        const batch = this.pendingUpstoxTicks;
        this.pendingUpstoxTicks = {};
        const futMoved = this.pendingFutTicks;
        this.pendingFutTicks = false;
        if (this.mergeUpstoxTicks(batch) > 0 || futMoved) {
          this.state.sourceMode = 'UPSTOX_LIVE';
          this.recomputeFromCurrentStocks();
          this.broadcast('upstox_tick', {
            ts: Date.now(),
            symbols: Object.keys(batch),
            upstox: this.upstox.getStatus(),
          });
          this.broadcast('state', this.getSseState());
        }
      }, 900);
    });
  }

  getUpstoxStatus() {
    return this.upstox.getStatus();
  }

  _saveEnv(updates) {
    saveDotEnvKeyValues(updates, this.envFile, { updateProcessEnv: this.persistProcessEnv });
  }

  updateUpstoxConfig({ apiKey, apiSecret, redirectUri, accessToken }) {
    const envUpdates = {};
    if (apiKey !== undefined) envUpdates.UPSTOX_API_KEY = String(apiKey).trim();
    if (apiSecret !== undefined && apiSecret !== '') envUpdates.UPSTOX_API_SECRET = String(apiSecret).trim();
    if (redirectUri !== undefined && String(redirectUri).trim()) {
      envUpdates.UPSTOX_REDIRECT_URI = String(redirectUri).trim();
    }
    const cleanToken = accessToken !== undefined ? normalizeBearerToken(accessToken) : '';
    if (cleanToken) {
      envUpdates.UPSTOX_ACCESS_TOKEN = cleanToken;
    }
    this._saveEnv(envUpdates);
    this.upstox.updateConfig({ apiKey, apiSecret, redirectUri, accessToken: cleanToken || undefined });

    if (this.upstox.isConnected() && !this.dryRun) {
      this.ensureUpstoxWebSocket().catch(() => {});
      this.runPollCycle().catch(() => {});
    }
    this.broadcast('state', this.getSseState());
    return {
      ok: true,
      status: this.upstox.getStatus(),
      authUrl: this.upstox.isConfigured() ? this.upstox.getAuthUrl() : null,
    };
  }

  async saveUpstoxAccessToken(rawToken, { verify = true } = {}) {
    const cleanToken = normalizeBearerToken(rawToken);
    if (!cleanToken) {
      const err = new Error('Upstox token is required');
      err.status = 400;
      throw err;
    }

    if (verify) {
      await this.upstox.verifyAccessToken(cleanToken);
    }

    const claims = decodeJwtClaims(cleanToken);
    const isLongLived = Boolean(
      claims?.expMs && claims?.iatMs && claims.expMs - claims.iatMs >= 30 * 86400 * 1000
    );
    const tokenSource = isLongLived ? 'analytics' : 'manual';

    this._saveEnv({
      UPSTOX_ACCESS_TOKEN: cleanToken,
      UPSTOX_EXTENDED_TOKEN: '',
    });
    this.upstox.updateConfig({
      accessToken: cleanToken,
      extendedToken: '',
      tokenSource,
    });

    if (this.upstox.isConnected() && !this.dryRun) {
      this.ensureUpstoxWebSocket().catch(() => {});
      this.runPollCycle().catch(() => {});
    }
    this.broadcast('state', this.getSseState());
    return { ok: true, status: this.upstox.getStatus() };
  }

  async completeUpstoxOAuth(code) {
    const profile = await this.upstox.exchangeCode(code);
    this._saveEnv({
      UPSTOX_ACCESS_TOKEN: this.upstox.accessToken,
      UPSTOX_EXTENDED_TOKEN: this.upstox.extendedToken || '',
    });
    if (!this.dryRun) {
      await this.runPollCycle();
      this.ensureUpstoxWebSocket().catch(() => {});
    }
    this.broadcast('state', this.getSseState());
    return { profile, status: this.upstox.getStatus() };
  }

  disconnectUpstox() {
    this.upstox.clearToken();
    this._saveEnv({
      UPSTOX_ACCESS_TOKEN: '',
      UPSTOX_EXTENDED_TOKEN: '',
    });
    this.clearMarketData();
    this.state.sourceMode = 'UPSTOX_DISCONNECTED';
    this.state.authStatus = 'NOT_CONNECTED';
    this.state.lastError = 'Upstox disconnected. Add your Upstox token in Settings.';
    this.broadcast('state', this.getSseState());
    return this.upstox.getStatus();
  }

  stop() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    clearTimeout(this.upstoxTickTimer);
    this.upstoxTickTimer = null;
    this.upstox.stopWebSocket();
  }

  async start() {
    if (this.dryRun) {
      await this.runPollCycle();
      printDryRunSummary(this.state, this.store);
      this.store.close();
      return;
    }

    const { server, broadcast } = createDashboardServer(this);
    this.broadcast = broadcast;

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
    });

    console.log(`🚀 Trade Block View by David running at ${this.dashboardUrl}`);

    await this.runPollCycle();
    this.startPollLoop();
  }
}

module.exports = { TradeBlockViewService };
