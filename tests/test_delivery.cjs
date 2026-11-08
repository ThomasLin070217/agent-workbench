const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

test('multiple processes sharing a ledger can claim a request only once', async () => {
  const { createDeliveryLedger } = await import('../mcp-server/delivery.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'delivery-race-'));
  const file = join(dir, 'ledger.sqlite3');
  createDeliveryLedger(file).close();
  try {
    const moduleUrl = pathToFileURL(join(__dirname, '../mcp-server/delivery.mjs')).href;
    const program = `import {createDeliveryLedger} from ${JSON.stringify(moduleUrl)};
      const db=createDeliveryLedger(process.argv[1]);
      try { db.claim('test','one-request','one-message'); console.log('claimed'); }
      catch(e) { if(!/pending or uncertain/.test(e.message))throw e;console.log('blocked'); }
      finally { db.close(); }`;
    const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', program, file]);
      let output = '', errors = '';
      child.stdout.on('data', x => output += x);
      child.stderr.on('data', x => errors += x);
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve(output.trim()) : reject(new Error(errors)));
    })));
    assert.equal(results.filter(x => x === 'claimed').length, 1);
    assert.equal(results.filter(x => x === 'blocked').length, 7);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('invalid or publicly readable delivery stores fail closed', async () => {
  const { createDeliveryLedger } = await import('../mcp-server/delivery.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'delivery-private-'));
  const file = join(dir, 'ledger.sqlite3');
  try {
    createDeliveryLedger(file).close();
    chmodSync(file, 0o644);
    assert.throws(() => createDeliveryLedger(file), /private/);
    chmodSync(file, 0o600);
    const link = join(dir, 'link'); symlinkSync(file, link);
    assert.throws(() => createDeliveryLedger(link), /private/);
    writeFileSync(file, 'broken sqlite file');
    assert.throws(() => createDeliveryLedger(file), /database/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
