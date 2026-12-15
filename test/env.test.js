'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveDotEnvKeyValues, assertEnvUpdatesSafe } = require('../src/config/env');

test('default store uses the new name and preserves existing database history', () => {
  const { FlowStore } = require('../src/store/db');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tbv-store-'));
  const original = process.cwd();
  try {
    process.chdir(root);
    const current = path.join('data', 'trade-block-view.db');
    const legacy = path.join('data', 'tredye-alerts.db');
    const first = new FlowStore();
    try {
      first.db.exec('CREATE TABLE history_marker (id INTEGER)');
    } finally {
      first.close();
    }
    fs.renameSync(current, legacy);
    const reopened = new FlowStore();
    try {
      assert.ok(reopened.db.prepare("SELECT name FROM sqlite_master WHERE name='history_marker'").get());
      assert.ok(!fs.existsSync(current));
    } finally {
      reopened.close();
    }
  } finally {
    process.chdir(original);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const tmpEnv = (content = '') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-block-view-env-'));
  const file = path.join(dir, '.env');
  if (content) fs.writeFileSync(file, content);
  return file;
};

test('a value with a line break is refused before anything is written', () => {
  const file = tmpEnv('UPSTOX_API_KEY=old\n');
  const before = fs.readFileSync(file, 'utf8');
  for (const bad of ['abc\nEXTRA_KEY=/bin/sh', 'abc\r\nX=1', 'abc\rX=1', 'a\0b', 'a\u2028b']) {
    let err;
    try {
      saveDotEnvKeyValues({ UPSTOX_API_SECRET: 'fine', UPSTOX_API_KEY: bad }, file, { updateProcessEnv: false });
    } catch (e) {
      err = e;
    }
    assert.ok(err, `expected a throw for ${JSON.stringify(bad)}`);
    assert.strictEqual(err.status, 400);
    assert.strictEqual(err.message, 'UPSTOX_API_KEY must be a single line');
    assert.ok(!err.message.includes('abc'), 'the message must not echo the value');
  }
  // nothing written, not even the valid key in the same call
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('process.env is not touched when the update is refused', () => {
  const file = tmpEnv();
  delete process.env.TBV_ENV_TEST_KEY;
  assert.throws(
    () => saveDotEnvKeyValues({ TBV_ENV_TEST_KEY: 'ok', TBV_ENV_TEST_BAD: 'x\ny' }, file),
    /TBV_ENV_TEST_BAD must be a single line/
  );
  assert.strictEqual(process.env.TBV_ENV_TEST_KEY, undefined);
  assert.strictEqual(fs.existsSync(file), false);
});

test('keys must be plain names', () => {
  assert.throws(() => assertEnvUpdatesSafe({ 'A\nB': 'x' }), /Invalid .env key/);
  assert.throws(() => assertEnvUpdatesSafe({ 'A=B': 'x' }), /Invalid .env key/);
  assert.throws(() => assertEnvUpdatesSafe({ '.*': 'x' }), /Invalid .env key/);
  assert.doesNotThrow(() => assertEnvUpdatesSafe({ UPSTOX_API_KEY: 'k', _X1: '', SKIPPED: undefined }));
});

test('values are written exactly, including $ patterns, and other lines are kept', () => {
  const file = tmpEnv('# comment\nUPSTOX_API_KEY=old\nPORT=4600\n');
  saveDotEnvKeyValues({ UPSTOX_API_KEY: "s3cr$&t$1$'", UPSTOX_API_SECRET: 'new$&' }, file, { updateProcessEnv: false });
  assert.strictEqual(
    fs.readFileSync(file, 'utf8'),
    "# comment\nUPSTOX_API_KEY=s3cr$&t$1$'\nPORT=4600\n\nUPSTOX_API_SECRET=new$&\n" // a new key is appended after a blank line, as before
  );
  saveDotEnvKeyValues({ UPSTOX_API_KEY: '' }, file, { updateProcessEnv: false });
  assert.match(fs.readFileSync(file, 'utf8'), /^UPSTOX_API_KEY=$/m);
});

test('POST /api/upstox/config with a line break in a field answers 400 and leaves .env alone', async () => {
  const { TradeBlockViewService } = require('../src/service/flow-service');
  const { createDashboardServer } = require('../src/server/server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-block-view-env-srv-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, 'UPSTOX_API_KEY=demo-key-1234\n');
  const svc = new TradeBlockViewService({
    dryRun: true,
    dbPath: path.join(dir, 'flow.sqlite'),
    envPath,
    upstox: {
      apiKey: 'demo-key-1234',
      apiSecret: 'demo-secret-1234',
      tokenFile: path.join(dir, 'upstox-token.json'),
      instrumentsFile: path.join(dir, 'upstox-instruments.json'),
      accessToken: '',
      extendedToken: '',
    },
  });
  const { server } = createDashboardServer(svc);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/api/upstox/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'evil\nPOLL_ALWAYS=true\nPORT=9999' }),
    });
    assert.strictEqual(res.status, 400);
    assert.match((await res.json()).error, /UPSTOX_API_KEY must be a single line/);
    assert.strictEqual(fs.readFileSync(envPath, 'utf8'), 'UPSTOX_API_KEY=demo-key-1234\n');
    assert.strictEqual(svc.upstox.apiKey, 'demo-key-1234'); // the in-memory config did not change either

    const ok = await fetch(`${base}/api/upstox/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'new-key-5678' }),
    });
    assert.strictEqual(ok.status, 200);
    assert.match(fs.readFileSync(envPath, 'utf8'), /^UPSTOX_API_KEY=new-key-5678$/m);
  } finally {
    await new Promise(resolve => server.close(resolve));
    svc.stop?.();
  }
});
