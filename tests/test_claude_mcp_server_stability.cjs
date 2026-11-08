// Claude review regressions: MCP server auth, disconnect/retry semantics, output bounds.
// Adapted for request_id contract by Codex; submitted for Claude Code follow-up review.
// Synthetic stubs only; loopback ephemeral ports; temporary dirs. No production state touched.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {mkdtempSync, rmSync, appendFileSync, existsSync, readdirSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const net = require('node:net');

const SERVER = join(__dirname, '..', 'mcp-server', 'server.mjs');
const TOKEN = 'review-only-token-0123456789abcdef0123456789abcdef';

const STUB = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const log = process.env.STUB_LOG;
function record(extra) {
  if (log) fs.appendFileSync(log, JSON.stringify(Object.assign({args, envHasMcpToken: !!process.env.MCP_AUTH_TOKEN}, extra)) + '\\n');
}
const cmd = args[0];
if (cmd === 'read' && args[2] === '199') {
    let rest = 'x'.repeat(3 * 1024 * 1024);
    const tick = () => {
      if (!rest) { process.exit(0); }
      const cut = rest.slice(0, 1 << 20); rest = rest.slice(1 << 20);
      if (!process.stdout.write(cut)) process.stdout.once('drain', tick); else setImmediate(tick);
    };
    tick(); return;
  }
if (cmd === 'say') {
  const msg = args[1] || '';
  record({cmd: 'say', msg, as: args.includes('--as') ? args[args.indexOf('--as') + 1] : null});
  if (msg.startsWith('MODE:slow')) { setTimeout(() => { process.stdout.write(JSON.stringify({ok: true, mode: 'slow', message: {id: 'stub-slow'}})); process.exit(0); }, 1500); return; }
  if (msg.startsWith('MODE:fail')) { process.stderr.write('boom ' + (process.env.SHAREDNET_API_KEY || '') + '\\n'); process.exit(3); }
  process.stdout.write(JSON.stringify({ok: true, message: {id: 'stub-message', content: msg}})); process.exit(0);
}
if (cmd === 'read') { record({cmd: 'read', args}); process.stdout.write(JSON.stringify({items: [{content: 'stub'}]})); process.exit(0); }
record({cmd: 'unknown', args});
process.exit(0);
`;

async function freePort() {
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise(r => srv.close(r));
  return port;
}

async function startServer(extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-mcp-'));
  const stubPath = join(dir, 'sharednet-stub.js');
  const {writeFileSync} = require('node:fs');
  writeFileSync(stubPath, STUB);
  const env = {
    ...process.env,
    SHAREDNET_BIN: stubPath,
    STUB_LOG: join(dir, 'calls.jsonl'),
    MCP_PORT: String(await freePort()),
    MCP_AUTH_TOKEN: TOKEN,
    MCP_DELIVERY_DB: join(dir, 'delivery.sqlite3'),
    SHAREDNET_SEAT: 'i_OWNER0001',
    SHAREDNET_CWD: dir,
    XDG_STATE_HOME: join(dir, 'xdg-state'),
    XDG_CONFIG_HOME: join(dir, 'xdg-config'),
  };
  delete env.MCP_PUBLIC_URL;
  delete env.MCP_ALLOWED_ORIGINS;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, [SERVER], {env, stdio: ['ignore', 'pipe', 'pipe']});
  let stderrBuf = '';
  child.stderr.on('data', d => { stderrBuf += d; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not boot: ' + stderrBuf.slice(0, 800))), 8000);
    child.stdout.on('data', chunk => {
      const m = /SharedNet MCP: http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(String(chunk));
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.on('exit', code => reject(new Error('server exited early ' + code + ' ' + stderrBuf.slice(0, 800))));
  });
  const stop = async () => { try { child.kill('SIGKILL'); } catch {} await new Promise(r => child.once('exit', r)).catch(() => {}); rmSync(dir, {recursive: true, force: true}); };
  return {dir, port, child, env, stderrBuf: () => stderrBuf, stop};
}

async function rpc(port, method, params, {token = TOKEN, headers = {}, init = {}} = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    ...init,
  });
  return res;
}

async function callTool(port, name, args, opts = {}) {
  if (name === 'room_say') args = {request_id: require('node:crypto').createHash('sha256').update(args.message || '').digest('hex'), ...args};
  await rpc(port, 'initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'claude-review', version: '1'}});
  return (await rpc(port, 'tools/call', {name, arguments: args}, opts)).json();
}

async function listTools(port) {
  return (await rpc(port, 'tools/list', {})).json();
}

const brief = v => { const s = JSON.stringify(v); return (s || '').length > 400 ? s.slice(0, 400) + '…[truncated]' : s; };

function readCalls(s) {
  const p = join(s.dir, 'calls.jsonl');
  if (!existsSync(p)) return [];
  return p.toString && require('node:fs').readFileSync(p, 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x));
}

test('auth failures never reach the CLI and the challenge is present', async () => {
  const s = await startServer();
  try {
    const missing = await fetch(`http://127.0.0.1:${s.port}/mcp`, {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'}, body: '{}'});
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate') || '', /Bearer/);
    const wrong = await rpc(s.port, 'tools/list', {}, {token: 'guess'});
    assert.equal(wrong.status, 401);
    assert.equal(readCalls(s).length, 0, 'no CLI call may run for unauthenticated requests');
    const health = await fetch(`http://127.0.0.1:${s.port}/health`, {headers: {Authorization: 'Bearer ' + TOKEN}});
    assert.equal(health.status, 200);
    assert.equal((await health.json()).service, 'sharednet-mcp');
  } finally { await s.stop(); }
});

test('server refuses insecure startup configuration', async () => {
  // Short token and impossible port must abort startup before serving anything.
  for (const [envPatch, reason] of [[{MCP_AUTH_TOKEN: 'short'}, 'token'], [{MCP_PORT: '99999'}, 'port']]) {
    const dir = mkdtempSync(join(tmpdir(), 'claude-mcp-neg-'));
    const child = spawn(process.execPath, [SERVER], {env: {...process.env, ...envPatch, MCP_PORT: envPatch.MCP_PORT || String(await freePort()), XDG_STATE_HOME: join(dir, 'a'), XDG_CONFIG_HOME: join(dir, 'b')}});
    const code = await new Promise(r => { child.on('exit', r); });
    assert.notEqual(code, 0, reason + ' must refuse to boot');
    rmSync(dir, {recursive: true, force: true});
  }
});

test('room_say contract: seat validation, dash guard, and no credential leak into the CLI env', async () => {
  const s = await startServer({SHAREDNET_API_KEY: 'sk-review-secret-0123456789'});
  try {
    const ok = await callTool(s.port, 'room_say', {message: 'review: dispatch probe'});
    assert.ok(!ok.result.isError, JSON.stringify(ok));
    const badSeat = await callTool(s.port, 'room_say', {message: 'x', seat: 'not-a-seat'});
    assert.ok(badSeat.result.isError && /seat/.test(badSeat.result.content[0].text));
    const nul = await callTool(s.port, 'room_say', {message: 'evil\0'});
    assert.ok(nul.result.isError, 'NUL rejected before CLI');
    const long = await callTool(s.port, 'room_say', {message: 'x'.repeat(65537)});
    assert.ok(long.result.isError, 'oversize message rejected before CLI');
    const dash = await callTool(s.port, 'room_say', {message: '--help'});
    assert.ok(!dash.result.isError, JSON.stringify(dash));
    const calls = readCalls(s);
    assert.equal(calls.length, 2, 'only probe and dash-guarded messages reach the CLI: ' + JSON.stringify(calls.map(c => c.msg)));
    assert.equal(calls[0].as, 'i_OWNER0001', 'configured seat is required and applied');
    assert.ok(calls[1].msg.startsWith(' --'), 'leading dash must be space-prefixed: ' + calls[1].msg);
    assert.equal(calls.every(c => !c.envHasMcpToken), true, 'MCP_AUTH_TOKEN must not leak to the spawned CLI');
  } finally { await s.stop(); }
});

test('seat binding and origin allowlist stay enforced', async () => {
  const s = await startServer({SHAREDNET_SEAT: 'i_OWNER0001'});
  try {
    const spoof = await callTool(s.port, 'room_say', {message: 'x', seat: 'i_GUEST0001'});
    assert.ok(spoof.result.isError && /bound/.test(spoof.result.content[0].text), JSON.stringify(spoof));
    const listed = await callTool(s.port, 'room_say', {message: 'y'});
    assert.ok(!listed.result.isError, JSON.stringify(listed));
    assert.equal(readCalls(s).map(c => c.as).join(','), 'i_OWNER0001', 'bound seat applied automatically');
    const wrongOrigin = await rpc(s.port, 'tools/list', {}, {headers: {Origin: 'https://evil.test'}});
    assert.equal(wrongOrigin.status, 403);
    const noOrigin = await rpc(s.port, 'tools/list', {});
    assert.equal(noOrigin.status, 200, 'server-to-server clients may omit Origin');
  } finally { await s.stop(); }
});

test('CLI failures surface as tool errors with the API key redacted', async () => {
  const s = await startServer({SHAREDNET_API_KEY: 'sk-review-secret-0123456789'});
  try {
    const failed = await callTool(s.port, 'room_say', {message: 'MODE:fail leak probe'});
    assert.ok(failed.result.isError, JSON.stringify(failed));
    const text = failed.result.content[0].text;
    assert.ok(!text.includes('sk-review-secret'), 'secret must be redacted: ' + text);
    assert.match(text, /uncertain/);
    const list = await listTools(s.port);
    assert.equal(list.result.tools.length, 3, 'server stays usable after a failed CLI run');
  } finally { await s.stop(); }
});

test('CLI output over 2 MiB is bounded and the server survives', async () => {
  const s = await startServer();
  try {
    const big = await callTool(s.port, 'room_read', {count: 199});
    const bigText = big.result && big.result.content ? big.result.content[0].text.slice(0, 200) : '';
    assert.ok(big.result.isError && /2 MiB/.test(bigText), brief({isError: !!big.result.isError, text: bigText}));
    const after = await callTool(s.port, 'room_read', {});
    assert.ok(!after.result.isError, 'recovery after oversized output');
  } finally { await s.stop(); }
});

test('client disconnect does not cancel delivery; a retried request returns the receipt without duplicating dispatch', async () => {
  const s = await startServer();
  try {
    let aborted = false;
    try {
      await callTool(s.port, 'room_say', {message: 'MODE:slow duplicate-probe'}, {init: {signal: AbortSignal.timeout(400)}});
    } catch { aborted = true; }
    assert.ok(aborted, 'client abort must throw before the slow CLI finished');
    // The spawned CLI keeps running to completion; the Room message WILL be delivered.
    await new Promise(r => setTimeout(r, 2200));
    const retry = await callTool(s.port, 'room_say', {message: 'MODE:slow duplicate-probe'});
    assert.ok(!retry.result.isError, JSON.stringify(retry));
    const probes = readCalls(s).filter(c => c.msg.includes('duplicate-probe'));
    assert.equal(probes.length, 1, 'same request_id must not produce a second delivery after disconnect');
    const list = await listTools(s.port);
    assert.equal(list.result.tools.length, 3, 'server healthy after disconnect');
    assert.equal(s.child.exitCode, null, 'server must not crash on client disconnect');
  } finally { await s.stop(); }
});

test('concurrent tools/calls stay isolated and all complete', async () => {
  const s = await startServer();
  try {
    const results = await Promise.all([1, 2, 3, 4].map(async i => callTool(s.port, 'room_say', {message: 'review: concurrent ' + i})));
    assert.deepEqual(results.map(r => !!r.result.isError), [false, false, false, false], JSON.stringify(results));
    assert.equal(readCalls(s).length, 4, 'each request reached the CLI exactly once');
    const messages = new Set(readCalls(s).map(c => c.msg));
    assert.equal(messages.size, 4, 'no cross-talk between parallel calls');
  } finally { await s.stop(); }
});

test('duplicate Authorization headers cannot wedge or crash the server', async () => {
  const s = await startServer();
  try {
    let status = null, threw = null;
    try {
      const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, {
        method: 'POST', signal: AbortSignal.timeout(4000),
        headers: [['Authorization', 'Bearer bad'], ['Authorization', 'Bearer ' + TOKEN], ['Content-Type', 'application/json'], ['Accept', 'application/json, text/event-stream']],
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}}),
      });
      status = res.status;
      await res.text();
    } catch (e) { threw = e.name; }
    assert.ok(threw === null, 'duplicate auth header must be answered, not hang: ' + threw);
    assert.equal(status, 401, 'mismatched first credential must not pass auth: got ' + status);
    assert.equal(s.child.exitCode, null, 'server process must survive');
    const good = await listTools(s.port);
    assert.equal(good.result.tools.length, 3, 'normal requests still work afterwards');
  } finally { await s.stop(); }
});

test('SIGTERM shuts the server down cleanly', async () => {
  const s = await startServer();
  try {
    s.child.kill('SIGTERM');
    const code = await new Promise(r => s.child.once('exit', r));
    assert.equal(code, 0, 'graceful SIGTERM exit');
  } finally { rmSync(s.dir, {recursive: true, force: true}); }
});
