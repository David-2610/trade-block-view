'use strict';

const { resolveGroww } = require('./groww');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { getFontsBundleCss } = require('./fonts-bundle');
const {
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
} = require('../client/orderblock');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_SETTINGS_DIR = path.resolve(__dirname, '../client/settings');
const NODE_MODULES_DIR = path.join(process.cwd(), 'node_modules');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isAllowedLocalHost(hostHeader, boundPort) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (boundPort) {
    if (raw === `localhost:${boundPort}` || raw === `127.0.0.1:${boundPort}` || raw === `[::1]:${boundPort}`) {
      return true;
    }
    if (Number(boundPort) === 80 && (raw === 'localhost' || raw === '127.0.0.1' || raw === '[::1]')) {
      return true;
    }
    return false;
  }
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(raw);
}

function createDashboardServer(appController) {
  const sseClients = new Set();
  // Keep the full event contract for other clients. The stage consumes
  // connection health and a revision timestamp, never alert lists or ticks.
  function stageState(data) {
    const up = data.upstox || data.broker || {};
    return { lastPollAt: data.lastPollAt, sourceMode: data.sourceMode, open: data.market?.open,
      upstox: { wsConnected: up.wsConnected, tokenExpired: up.tokenExpired, lastTickAt: up.lastTickAt } };
  }

  function broadcast(event, data) {
    let msg, compact;
    for (const client of sseClients) {
      try {
        if (client.stageOnly && event !== 'upstox') {
          if (event !== 'state') continue;
          compact ??= 'event: state\ndata: ' + JSON.stringify(stageState(data)) + '\n\n';
          client.write(compact);
        } else {
          msg ??= 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
          client.write(msg);
        }
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  const server = http.createServer(app);

  // Reject DNS-rebinding requests whose Host header is not localhost:<port> or 127.0.0.1:<port>
  app.use((req, res, next) => {
    const boundPort = server.address()?.port;
    if (!isAllowedLocalHost(req.headers.host, boundPort)) {
      return res.status(403).json({ error: 'Forbidden: invalid Host header' });
    }
    return next();
  });

  // Gzip / Deflate compression for all HTML, CSS, JS, fonts, and API JSON (skip SSE stream)
  app.use(
    compression({
      threshold: 512,
      filter: (req, res) => {
        if (req.path === '/api/events') return false;
        return compression.filter(req, res);
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));

  // Handle malformed JSON payloads cleanly
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  // Helper to wrap async handlers cleanly
  const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // SSE endpoint (real-time push)
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.stageOnly = req.query.view === 'stage';
    const initial = appController.getSseState ? appController.getSseState() : appController.getPublicState();
    res.write('event: state\ndata: ' + JSON.stringify(res.stageOnly ? stageState(initial) : initial) + '\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  app.get('/api/groww/terminal', asyncHandler(async (req, res) => {
    const symbol = String(req.query.symbol || '');
    const inst = appController.upstox.instrumentBySymbol.get(symbol);
    if (!inst?.isin || inst.isin !== req.query.isin) return res.status(404).json({ url: null });
    try {
      const url = await resolveGroww(symbol, inst.isin);
      res.json({ url });
    } catch {
      res.status(503).json({ url: null });
    }
  }));

  // Full dashboard state
  app.get('/api/state', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(appController.getPublicState());
  });

  // Trade Block View Live Snapshot (/api/ob/live/snapshot)
  app.get(
    '/api/ob/live/snapshot',
    asyncHandler(async (req, res) => {
      const sector = String(req.query.sector || 'ALL');
      const side = String(req.query.side || 'ALL');
      const sort = String(req.query.sort || 'MAX_GAINS');
      let filters;
      try {
        filters = require('../engine/scanner').bounds(JSON.parse(req.query.filters || '{}'));
      } catch {
        return res.status(400).json({ error: 'Invalid scanner ranges' });
      }
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector, side, sort, filters });
      res.set('Cache-Control', 'private, no-cache');
      res.json(snap);
    })
  );

  // Stock detail (candles + OBs + depth + profile)
  app.get(
    '/api/stock/:symbol',
    asyncHandler(async (req, res) => {
      const symbol = decodeURIComponent(req.params.symbol).toUpperCase();
      const detail = await appController.getStockDetail(symbol);
      if (!detail) {
        return res.status(404).json({ error: `Stock ${symbol} not found in current snapshot` });
      }
      res.set('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  // Trigger immediate Upstox poll
  app.post(
    '/api/poll',
    asyncHandler(async (_req, res) => {
      const result = await appController.runPollCycle();
      res.json({ ok: Boolean(result?.ok), ...result, state: appController.getPublicState() });
    })
  );

  // Update settings
  app.post('/api/settings', (req, res) => {
    const updated = appController.updateConfig(req.body || {});
    res.json({ ok: true, config: updated });
  });

  // Upstox OAuth2 & Real-time Feed Endpoints
  app.get('/api/upstox/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: appController.getUpstoxStatus() });
  });

  app.post('/api/upstox/config', (req, res) => {
    const body = req.body || {};
    const out = appController.updateUpstoxConfig(body);
    res.json(out);
  });

  app.post(
    '/api/upstox/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const out = await appController.saveUpstoxAccessToken(token);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({ ok: false, error: err?.message || 'Failed to save Upstox token' });
      }
    })
  );

  app.get('/api/upstox/login', (_req, res) => {
    try {
      const url = appController.upstox.getAuthUrl();
      res.redirect(302, url);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get(
    '/api/upstox/callback',
    asyncHandler(async (req, res) => {
      const { code, error, error_description: errorDesc } = req.query;
      if (error) {
        return res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Upstox Authorization Failed</h2>` +
              `<p>${escapeHtml(errorDesc || error)}</p>` +
              `<a href="/" style="color:#19E58C">Return to Terminal</a></body>`
          );
      }
      if (!code) {
        return res.status(400).send('Missing Upstox authorization code.');
      }
      const { profile } = await appController.completeUpstoxOAuth(String(code));
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Upstox Real-Time Feed Connected</h2>` +
          `<p>Signed in as <strong>${escapeHtml(profile.user_name || profile.user_id || 'Upstox User')}</strong>.</p>` +
          `<p>Live quotes &amp; WebSocket V3 feed are now active on your local terminal.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Trade Block View</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  app.post('/api/upstox/disconnect', (_req, res) => {
    const status = appController.disconnectUpstox();
    res.json({ ok: true, status });
  });

  // Local npm-installed vendor assets (immutable aggressive caching)
  const vendorCacheOpts = { maxAge: '365d', immutable: true };
  app.get('/vendor/fonts.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(getFontsBundleCss());
  });
  app.get(['/trade-block-view.svg', '/favicon.ico'], (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../../public/trade-block-view.svg'));
  });
  app.use('/vendor/fonts', express.static(path.join(NODE_MODULES_DIR, '@fontsource'), vendorCacheOpts));
  app.get('/vendor/gsap.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'gsap/dist/gsap.min.js'), vendorCacheOpts);
  });

  // Modular OrderBlock & Settings client bundles (ETag revalidated)
  app.get('/static/ob/orderblock.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockCssBundle());
  });
  app.get('/static/ob/orderblock-light.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockLightCss());
  });
  app.get('/static/ob/scanner.js', (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../client/orderblock/js/scanner-panel.js'));
  });
  app.get('/static/ob/orderblock.js', (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockJsBundle());
  });
  app.get('/static/settings/settings.css', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings.css'));
  });
  app.get(['/settings.js', '/static/settings/settings-controller.js'], (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings-controller.js'));
  });
  app.get('/market-hours.js', (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../market/hours.js'));
  });

  // Trade Block View & dedicated Settings page
  app.get(['/', '/app', '/app/orderblock'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'orderblock.html'));
  });
  // Alert outcome / edge report (forward returns, MFE/MAE, T1-vs-stop by signal group)
  app.get('/api/edge-report', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(
      appController.getEdgeReport({
        days: req.query.days,
      })
    );
  });

  // Week-by-week edge of each order-block rule, from the backtest (refreshed after each session)
  app.get('/api/edge/ob-rules', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const t = appController.getObRuleTrend?.();
    res.json(t ? { ok: true, ...t } : { ok: false, error: 'No rule trend yet: run npm run backtest:trend' });
  });

  app.get(['/edge', '/app/edge'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'edge.html'));
  });

  app.get(['/settings', '/app/settings'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'settings.html'));
  });

  // Static assets from src/server/public
  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      maxAge: 0,
    })
  );

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
  });

  return { server, broadcast };
}

module.exports = { createDashboardServer };
