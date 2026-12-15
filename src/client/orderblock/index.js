const fs = require('fs');
const path = require('path');

const CSS_DIR = path.join(__dirname, 'css');
const JS_DIR = path.join(__dirname, 'js');

const DARK_CSS_FILES = [
  'core-stage.css',
  'mobile-stack.css',
  'shell-ui.css',
];

const LIGHT_CSS_FILE = 'light-theme.css';

const STAGE_JS_MODULES = [
  'math-and-model.js',
  'stage-funnel.js',
  'tiles-tickets.js',
  'fx-inspector.js',
  'mobile-stack.js',
  'controls-boot.js',
];

let cachedCssBundle = null;
let cachedCssMtime = 0;
let cachedLightCss = null;
let cachedLightMtime = 0;
let cachedJsBundle = null;
let cachedJsMtime = 0;

function readModule(dir, name) {
  return fs.readFileSync(path.join(dir, name), 'utf8');
}

function maxMtime(dir, names) {
  let max = 0;
  for (const name of names) {
    try {
      const m = fs.statSync(path.join(dir, name)).mtimeMs;
      if (m > max) max = m;
    } catch {}
  }
  return max;
}

function getOrderBlockCssBundle() {
  const mtime = maxMtime(CSS_DIR, DARK_CSS_FILES);
  if (!cachedCssBundle || mtime !== cachedCssMtime) {
    cachedCssBundle = DARK_CSS_FILES.map((name) => `/* === ${name} === */\n${readModule(CSS_DIR, name)}`).join('\n');
    cachedCssMtime = mtime;
  }
  return cachedCssBundle;
}

function getOrderBlockLightCss() {
  const mtime = maxMtime(CSS_DIR, [LIGHT_CSS_FILE]);
  if (!cachedLightCss || mtime !== cachedLightMtime) {
    cachedLightCss = `/* === ${LIGHT_CSS_FILE} === */\n${readModule(CSS_DIR, LIGHT_CSS_FILE)}`;
    cachedLightMtime = mtime;
  }
  return cachedLightCss;
}

function getOrderBlockTestScripts() {
  const s1 = readModule(JS_DIR, 'theme-canvas.js');
  const s2 = readModule(JS_DIR, 'live-feed.js');
  const stageBody = STAGE_JS_MODULES.map((name) => `/* === ${name} === */\n${readModule(JS_DIR, name)}`).join('\n');
  const s3 = `(function(){\n"use strict";\n${stageBody}\n})();\n`;
  return [s1, s2, s3];
}

function getOrderBlockJsBundle() {
  const mtime = maxMtime(JS_DIR, ['theme-canvas.js', 'live-feed.js', ...STAGE_JS_MODULES]);
  if (!cachedJsBundle || mtime !== cachedJsMtime) {
    const [s1, s2, s3] = getOrderBlockTestScripts();
    cachedJsBundle = `/* === theme-canvas.js === */\n${s1}\n/* === live-feed.js === */\n${s2}\n/* === OrderBlock Stage Engine === */\n${s3}`;
    // Use the platform binary shipped with Next when available. Standalone
    // installs without a matching native compiler can still serve the source.
    try {
      const suffix = process.platform === 'win32' ? '-msvc' : process.platform === 'linux' ? '-gnu' : '';
      const compiler = require('@next/swc-' + process.platform + '-' + process.arch + suffix);
      const options = Buffer.from(JSON.stringify({ compress: false, mangle: true }));
      cachedJsBundle = compiler.minifySync(Buffer.from(cachedJsBundle), options).code;
    } catch { /* optional build acceleration */ }
    cachedJsMtime = mtime;
  }
  return cachedJsBundle;
}

module.exports = {
  DARK_CSS_FILES,
  LIGHT_CSS_FILE,
  STAGE_JS_MODULES,
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
  getOrderBlockTestScripts,
};
