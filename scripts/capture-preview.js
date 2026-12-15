#!/usr/bin/env node
'use strict';
/**
 * Re-captures the README preview from the running dashboard:
 *   docs/demo.gif          9-frame walkthrough (overview, bull/bear hover inspector, Setup Score sort,
 *                          Bullish and Bearish views, light overview and hover, the Edge report)
 *   docs/preview-dark.jpg  dark hover inspector
 *   docs/preview-light.jpg light overview
 *   docs/preview-edge.jpg  the "Order-block rules over time" panel on /edge
 *
 * Needs the service running (npm start, or the launchd service), ffmpeg on PATH and a Chromium:
 * CHROME_PATH, else Playwright's cached Chromium, else Google Chrome / Chromium in /Applications.
 *
 *   npm run preview                       # http://localhost:${PORT:-4600}, writes docs/
 *   npm run preview -- --url http://localhost:4600 --out docs --keep
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const W = 1600;
const H = 876;
const GIF_WIDTH = 1280;
const SLIDE_SEC = 1.6;
const LAST_SLIDE_SEC = 2.4;
const LOAD_MS = 16000; // the funnel animates in and the tape seeds before the first frame
const SETTLE_MS = 9000; // a filter or sort change re-runs the funnel animation
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseArgs(argv, env = process.env) {
  const opts = { url: `http://localhost:${env.PORT || 4600}`, out: path.join(ROOT, 'docs'), keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') opts.url = String(argv[++i] || '').replace(/\/+$/, '');
    else if (a === '--out') opts.out = path.resolve(argv[++i] || opts.out);
    else if (a === '--keep') opts.keep = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  return opts;
}

/** First Chromium found: CHROME_PATH, newest Playwright Chromium, then installed browsers. */
function findChrome(env = process.env, exists = fs.existsSync, readdir = d => fs.readdirSync(d)) {
  if (env.CHROME_PATH) {
    if (exists(env.CHROME_PATH)) return env.CHROME_PATH;
    throw new Error(`CHROME_PATH not found: ${env.CHROME_PATH}`);
  }
  const home = env.HOME || os.homedir();
  const join = home.startsWith('/') ? path.posix.join : path.join;
  const pwRoots = [join(home, 'Library/Caches/ms-playwright'), join(home, '.cache/ms-playwright')];
  if (env.LOCALAPPDATA) pwRoots.push(join(env.LOCALAPPDATA, 'ms-playwright'));
  const pwBins = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
    'chrome-linux/chrome',
    'chrome-linux64/chrome',
  ];
  for (const root of pwRoots) {
    if (!exists(root)) continue;
    const dirs = readdir(root)
      .filter(d => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const d of dirs) for (const b of pwBins) if (exists(join(root, d, b))) return join(root, d, b);
  }
  const installed = [
    ...[env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)
      .map(root => path.join(root, 'Google/Chrome/Application/chrome.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const hit = installed.find(p => exists(p));
  if (hit) return hit;
  throw new Error('no Chromium found: set CHROME_PATH, or run `npx playwright install chromium`');
}

/** ffmpeg arguments: slides (sorted PNGs) -> looping GIF, one palette per slide, last slide held longer. */
function gifArgs(slideGlob, outFile) {
  return [
    '-v', 'error', '-y',
    '-framerate', `1/${SLIDE_SEC}`, '-pattern_type', 'glob', '-i', slideGlob,
    '-filter_complex',
    `[0:v]fps=10,scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1:dither=sierra2_4a,mpdecimate=hi=1:lo=1:frac=0`,
    '-fps_mode', 'vfr', '-loop', '0', '-final_delay', String(Math.round(LAST_SLIDE_SEC * 100)),
    outFile,
  ];
}

function ffmpeg(args) {
  execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'inherit'] });
}

async function devtools(port) {
  let list = [];
  for (let i = 0; i < 75 && !list.length; i++) {
    try {
      list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(t => t.type === 'page');
    } catch {}
    if (!list.length) await sleep(200);
  }
  if (!list.length) throw new Error('Chromium did not open a DevTools page');
  const ws = new WebSocket(list[0].webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 << 20 });
  await new Promise((res, rej) => ws.once('open', res).once('error', rej));
  let id = 0;
  const pending = new Map();
  ws.on('message', m => {
    const d = JSON.parse(m);
    const p = d.id && pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    d.error ? p.rej(new Error(d.error.message)) : p.res(d.result);
  });
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  return { ws, send };
}

async function capture(opts) {
  const slides = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-block-view-preview-'));
  const profile = path.join(slides, 'profile');
  const port = 9300 + Math.floor(Math.random() * 600);
  const chrome = spawn(findChrome(), [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    `--window-size=${W},${H}`, '--hide-scrollbars', '--force-device-scale-factor=1',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank',
  ], { stdio: 'ignore' });
  const log = m => console.log(`[preview] ${m}`);
  try {
    const { ws, send } = await devtools(port);
    const evalJs = async expr =>
      (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
    await send('Page.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });

    const theme = v => send('Network.setCookie', { name: 'ob_theme', value: v, url: opts.url });
    const go = async (url, waitMs) => {
      await send('Page.navigate', { url });
      await sleep(waitMs);
    };
    const move = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const park = () => move(4, H - 4); // pointer off every tile
    const shot = async (name, clip) => {
      const r = await send('Page.captureScreenshot', {
        format: 'png',
        ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true } : {}),
      });
      fs.writeFileSync(path.join(slides, `${name}.png`), Buffer.from(r.data, 'base64'));
      log(`captured ${name}`);
    };
    // the funnel's mosaic cell (not the ticket) of a side's #1 pick, for the hover inspector
    const hover = async (side, name) => {
      const c = await evalJs(`(() => {
        const t = document.querySelector('.ticket.${side}.p1'); if (!t) return null;
        const k = t.dataset.k;
        const el = [...document.querySelectorAll('[data-k]')]
          .find(e => e.dataset.k === k && !e.closest('.ticket') && e.getBoundingClientRect().width > 20);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { k, x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 30) };
      })()`);
      if (!c) throw new Error(`no ${side} pick to hover: is the dashboard showing data?`);
      await move(c.x - 40, c.y);
      await sleep(150);
      await move(c.x, c.y);
      await sleep(1600);
      await shot(name);
      await park();
      await sleep(600);
    };
    const pill = async side => {
      await evalJs(`document.querySelector('.obc-pill[data-side="${side}"]').click()`);
      await sleep(SETTLE_MS);
    };
    const sort = async v => {
      await evalJs(`(() => { const s = document.getElementById('obSortSel'); s.value = '${v}';
        s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await sleep(SETTLE_MS);
    };

    await theme('dark');
    await go(`${opts.url}/`, LOAD_MS);
    if (!(await evalJs(`document.querySelectorAll('.ticket').length`))) {
      throw new Error(`no tickets on ${opts.url}/ after ${LOAD_MS / 1000}s`);
    }
    await park();
    await shot('01-overview-dark');
    await hover('buy', '02-hover-bull-dark');
    await hover('sell', '03-hover-bear-dark');
    await sort('SETUP_SCORE');
    await shot('04-setup-score-dark');
    await sort('MAX_GAINS');
    await pill('BULL');
    await shot('05-bullish-dark');
    await pill('BEAR');
    await shot('06-bearish-dark');
    await pill('ALL');

    await theme('light');
    await go(`${opts.url}/`, LOAD_MS);
    await park();
    await shot('07-overview-light');
    await hover('buy', '08-hover-bull-light');

    await theme('dark'); // leave the profile on the default theme
    await go(`${opts.url}/edge`, 4000);
    await park();
    await shot('09-edge-dark');
    const sec = await evalJs(`(() => { const el = document.getElementById('obRules'); if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`);
    if (sec && sec.height > 40) {
      await shot('edge-rules', {
        x: Math.max(0, sec.x - 12), y: Math.max(0, sec.y - 12),
        width: Math.min(W, sec.width + 24), height: sec.height + 24,
      });
    } else {
      log('no rule charts on /edge yet (run npm run backtest:trend); keeping the old preview-edge.jpg');
    }
    ws.close();
  } finally {
    chrome.kill('SIGTERM');
  }
  return slides;
}

function encode(slides, out) {
  fs.mkdirSync(out, { recursive: true });
  const s = name => path.join(slides, name);
  const jpg = (src, dst, scale) =>
    ffmpeg(['-v', 'error', '-y', '-i', s(src), ...(scale ? ['-vf', scale] : []), '-q:v', '3', path.join(out, dst)]);
  jpg('02-hover-bull-dark.png', 'preview-dark.jpg');
  jpg('07-overview-light.png', 'preview-light.jpg');
  if (fs.existsSync(s('edge-rules.png'))) jpg('edge-rules.png', 'preview-edge.jpg', 'scale=1264:-1');
  ffmpeg(gifArgs(path.join(slides, '0*.png'), path.join(out, 'demo.gif')));
  for (const f of ['demo.gif', 'preview-dark.jpg', 'preview-light.jpg', 'preview-edge.jpg']) {
    const p = path.join(out, f);
    if (fs.existsSync(p)) console.log(`[preview] ${path.relative(ROOT, p)}  ${(fs.statSync(p).size / 1e6).toFixed(2)} MB`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('usage: npm run preview [-- --url http://localhost:4600] [--out docs] [--keep]');
    return;
  }
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    throw new Error('ffmpeg not found on PATH (brew install ffmpeg)');
  }
  try {
    const r = await fetch(`${opts.url}/api/upstox/status`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (err) {
    throw new Error(`dashboard not reachable at ${opts.url} (${err.message}): start it with npm start`);
  }
  const slides = await capture(opts);
  encode(slides, opts.out);
  if (opts.keep) console.log(`[preview] slides kept in ${slides}`);
  else fs.rmSync(slides, { recursive: true, force: true });
}

if (require.main === module) {
  main().catch(err => {
    console.error(`[preview] ${err.message}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, findChrome, gifArgs };
