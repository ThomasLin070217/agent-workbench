const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

test('thread targets remain bound across retries, restart and the new-conversation default', async () => {
  const { createDeliveryLedger } = await import('../mcp-server/delivery.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'delivery-thread-'));
  const file = join(dir, 'ledger.sqlite3');
  let ledger = createDeliveryLedger(file);
  const thread = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  const args = ['scope', 'continue-request', 'message', 'TASK-CONTINUE', 'desktop', true, undefined];
  try {
    ledger.claim(...args, thread);
    ledger.complete('scope', 'continue-request', 'receipt');
    ledger.close();
    ledger = createDeliveryLedger(file);
    assert.equal(ledger.claim(...args, thread).result, 'receipt');
    assert.throws(() => ledger.claim(...args, other), /different thread target/);
    assert.throws(() => ledger.claim(...args), /different thread target/);
    assert.throws(() => ledger.claim(...args, null), /different thread target/);
    assert.equal(ledger.find('scope', 'TASK-CONTINUE')[0].thread_target, thread);
    ledger.claim('scope', 'new-request', 'new');
    ledger.complete('scope', 'new-request', 'new receipt');
    assert.equal(ledger.claim('scope', 'new-request', 'new', null, 'headless', false, undefined, null).result, 'new receipt');
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('project targets distinguish omitted, Ungrouped and a named project across retries', async () => {
  const { createDeliveryLedger } = await import('../mcp-server/delivery.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'delivery-project-'));
  let ledger = createDeliveryLedger(join(dir, 'ledger.sqlite3'));
  try {
    const args = ['scope', 'project-request', 'message', 'TASK-PROJECT', 'desktop', true];
    assert.equal(ledger.claim(...args, null).cached, false);
    ledger.complete('scope', 'project-request', 'receipt');
    ledger.close();
    ledger = createDeliveryLedger(join(dir, 'ledger.sqlite3'));
    assert.equal(ledger.claim(...args, null).result, 'receipt');
    assert.throws(() => ledger.claim(...args), /different project target/);
    assert.throws(() => ledger.claim(...args, 'local-one'), /different project target/);
    ledger.claim('scope', 'legacy-request', 'message');
    ledger.complete('scope', 'legacy-request', 'legacy receipt');
    assert.equal(ledger.claim('scope', 'legacy-request', 'message').result, 'legacy receipt');
    assert.throws(() => ledger.claim('scope', 'legacy-request', 'message', null, 'headless', false, null), /different project target/);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('old delivery stores migrate without changing omitted project targets', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const { createDeliveryLedger } = await import('../mcp-server/delivery.mjs');
  const { createHash } = require('node:crypto');
  const dir = mkdtempSync(join(tmpdir(), 'delivery-migrate-'));
  const file = join(dir, 'ledger.sqlite3');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE delivery (scope TEXT, request_id TEXT, body_hash TEXT, status TEXT, result TEXT, PRIMARY KEY(scope,request_id))');
  old.prepare('INSERT INTO delivery VALUES (?,?,?,?,?)').run('scope', 'old-request', createHash('sha256').update('old').digest('hex'), 'sent', 'old receipt');
  old.close();
  chmodSync(file, 0o600);
  const ledger = createDeliveryLedger(file);
  try {
    assert.equal(ledger.claim('scope', 'old-request', 'old').result, 'old receipt');
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
