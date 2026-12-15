'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { parseArgs, findChrome, gifArgs } = require('../scripts/capture-preview');

test('preview options default to the local dashboard and docs/', () => {
  const o = parseArgs([], { PORT: '4700' });
  assert.strictEqual(o.url, 'http://localhost:4700');
  assert.strictEqual(o.out, path.join(__dirname, '..', 'docs'));
  assert.strictEqual(o.keep, false);
  const p = parseArgs(['--url', 'http://127.0.0.1:4600/', '--out', 'tmp/x', '--keep'], {});
  assert.strictEqual(p.url, 'http://127.0.0.1:4600');
  assert.strictEqual(p.out, path.resolve('tmp/x'));
  assert.strictEqual(p.keep, true);
  assert.throws(() => parseArgs(['--nope'], {}), /unknown option/);
});

test('findChrome prefers CHROME_PATH, then the newest Playwright Chromium, then installed Chrome', () => {
  const home = '/h';
  const pw = '/h/Library/Caches/ms-playwright';
  const bin = 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const files = new Set([pw, `${pw}/chromium-1194/${bin}`, `${pw}/chromium-1228/${bin}`, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']);
  const exists = p => files.has(p);
  const readdir = () => ['chromium-1194', 'chromium_headless_shell-1228', 'chromium-1228', 'ffmpeg-1011'];
  assert.strictEqual(findChrome({ HOME: home, CHROME_PATH: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }, exists, readdir),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.throws(() => findChrome({ HOME: home, CHROME_PATH: '/missing' }, exists, readdir), /CHROME_PATH not found/);
  assert.strictEqual(findChrome({ HOME: home }, exists, readdir), `${pw}/chromium-1228/${bin}`);
  assert.strictEqual(findChrome({ HOME: '/nobody' }, exists, () => []), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.throws(() => findChrome({ HOME: '/nobody' }, () => false, () => []), /no Chromium found/);
});

test('the GIF holds each slide 1.6 s and the last one 2.4 s', () => {
  const a = gifArgs('/s/0*.png', '/o/demo.gif');
  assert.strictEqual(a[a.indexOf('-framerate') + 1], '1/1.6');
  assert.strictEqual(a[a.indexOf('-final_delay') + 1], '240');
  assert.strictEqual(a.at(-1), '/o/demo.gif');
  assert.match(a[a.indexOf('-filter_complex') + 1], /scale=1280:-1.*paletteuse=new=1.*mpdecimate/);
});
