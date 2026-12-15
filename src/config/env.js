'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadDotEnv(envPath = path.join(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// a line break (or NUL) in a value would end its line and write extra KEY=value lines into .env,
// e.g. an API key of "abc\nSOME_COMMAND=..." — and those lines take effect on the next start
const UNSAFE_VALUE = /[\r\n\0\u2028\u2029]/;

function badEnvInput(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/** Throws (status 400) before anything is written if a key is not a plain name or a value is not one line. */
function assertEnvUpdatesSafe(updates) {
  for (const [key, val] of Object.entries(updates || {})) {
    if (!ENV_KEY.test(key)) throw badEnvInput(`Invalid .env key: ${JSON.stringify(key)}`);
    // the message names the key only: values are often secrets
    if (val !== undefined && UNSAFE_VALUE.test(String(val))) throw badEnvInput(`${key} must be a single line`);
  }
}

function saveDotEnvKeyValues(
  updates,
  envPath = path.join(process.cwd(), '.env'),
  { updateProcessEnv = true } = {}
) {
  assertEnvUpdatesSafe(updates);
  let content = '';
  const defaultEnvPath = path.join(process.cwd(), '.env');
  const exampleEnvPath = path.join(process.cwd(), '.env.example');
  if (fs.existsSync(envPath)) {
    content = fs.readFileSync(envPath, 'utf8');
  } else if (envPath === defaultEnvPath && fs.existsSync(exampleEnvPath)) {
    content = fs.readFileSync(exampleEnvPath, 'utf8');
  }

  for (const [key, val] of Object.entries(updates)) {
    if (val === undefined) continue;
    if (updateProcessEnv) process.env[key] = String(val);
    const line = `${key}=${val}`;
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      // a function, so "$&", "$1" etc. in a value are written as-is, not expanded by replace()
      content = content.replace(regex, () => line);
    } else {
      content += `\n${line}`;
    }
  }
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, content.trim() + '\n', { mode: 0o600 });
}

module.exports = { loadDotEnv, saveDotEnvKeyValues, assertEnvUpdatesSafe };
