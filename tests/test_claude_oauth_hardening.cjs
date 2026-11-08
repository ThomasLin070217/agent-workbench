// Claude review regressions: expired/revoked token states, credential-file posture, replay races.
// Synthetic tokens and temporary state files only; loopback ephemeral ports.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync, mkdirSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createHash} = require('node:crypto');

const hash = v => createHash('sha256').update(v).digest('hex');
const CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ADMIN = 'review-admin-token-0123456789abcdef';

// Mirrors the working test_oauth.cjs pattern: listen first so the OAuth issuer,
// the state file, and requested resources use the identical origin string.
async function attach(oauth, fixedOrigin) {
  const express = (await import('../mcp-server/node_modules/express/index.js')).default;
  const app = express();
  app.use(oauth.router);
  const port = fixedOrigin ? Number(new URL(fixedOrigin).port) : 0;
  const server = app.listen(port, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  return {server, origin: fixedOrigin || `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r))};
}

async function liveApp(stateFile) {
  const {createOAuth} = await import('../mcp-server/oauth.mjs');
  const express = (await import('../mcp-server/node_modules/express/index.js')).default;
  const bare = express();
  const server = bare.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await new Promise(r => server.close(r));
  const oauth = createOAuth({issuer: origin, stateFile, adminToken: ADMIN});
  const app = await attach(oauth, origin);
  app.oauth = oauth;
  return app;
}

const jsonReq = body => ({method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
const form = body => ({method: 'POST', body: new URLSearchParams(body)});

async function beginAuthorization(app) {
  const client = await (await fetch(app.origin + '/register', jsonReq({redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', scope: 'room'}))).json();
  const verifier = 'y'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({client_id: client.client_id, response_type: 'code', redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', scope: 'room', state: 'st', resource: app.origin + '/mcp'});
  const res = await fetch(app.origin + '/authorize?' + params, {redirect: 'manual'});
  return {client, verifier, approvalPath: res.headers.get('location')};
}

function exchange(app, client, verifier, code) {
  return form({client_id: client.client_id, grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: verifier, resource: app.origin + '/mcp'});
}

async function approvedCode(app, authz) {
  const id = authz.approvalPath.split('/').at(-1);
  assert.equal((await fetch(app.origin + '/oauth/local-approve/' + id, {method: 'POST', headers: {Authorization: 'Bearer ' + ADMIN}})).status, 200);
  const redirect = new URL((await fetch(app.origin + authz.approvalPath, {redirect: 'manual'})).headers.get('location'));
  assert.equal(redirect.searchParams.get('state'), 'st', 'state must round-trip');
  return redirect.searchParams.get('code');
}

test('expired tokens persisted in state fail closed; live ones verify', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const stateFile = join(dir, 'oauth.json');
  const {createOAuth} = await import('../mcp-server/oauth.mjs');
  const issuer = 'http://127.0.0.1:3987';
  const now = Math.floor(Date.now() / 1000);
  const row = (kind, offset) => ({clientId: 'c-old', kind, expires: now + offset, resource: issuer + '/mcp', scopes: ['room']});
  writeFileSync(stateFile, JSON.stringify({
    issuer: issuer + '/',
    clients: {'c-old': {client_id: 'c-old', redirect_uris: [CALLBACK]}},
    tokens: {[hash('dead-access')]: row('access', -10), [hash('dead-refresh')]: row('refresh', -10), [hash('live-access')]: row('access', 300)},
    approvedClients: {},
  }), {mode: 0o600});
  const oauth = createOAuth({issuer, stateFile, adminToken: ADMIN});
  await assert.rejects(oauth.provider.verifyAccessToken('dead-access'), /Invalid access token/);
  await assert.rejects(oauth.provider.exchangeRefreshToken({client_id: 'c-old'}, 'dead-refresh'), /Invalid refresh token/);
  assert.ok(await oauth.provider.verifyAccessToken('live-access'), 'control: non-expired row works');
  rmSync(dir, {recursive: true, force: true});
});

test('state file posture: world-readable, directory, symlink, corrupt JSON all refuse to boot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const {createOAuth} = await import('../mcp-server/oauth.mjs');
  const stateFile = join(dir, 'oauth.json');
  const options = {issuer: 'http://127.0.0.1:3987', stateFile, adminToken: ADMIN};
  writeFileSync(stateFile, JSON.stringify({issuer: 'http://127.0.0.1:3987/', clients: {}, tokens: {}}), {mode: 0o600});
  assert.doesNotThrow(() => createOAuth(options), 'baseline private file boots');
  chmodSync(stateFile, 0o644);
  assert.throws(() => createOAuth(options), /private user-owned regular file/, 'group/other bits must abort boot');
  chmodSync(stateFile, 0o600);
  const asDir = join(dir, 'dir-state');
  mkdirSync(asDir);
  assert.throws(() => createOAuth({...options, stateFile: asDir}), /private user-owned regular file/);
  const asLink = join(dir, 'link-state');
  symlinkSync(stateFile, asLink);
  assert.throws(() => createOAuth({...options, stateFile: asLink}), /private user-owned regular file/, 'symlink must not be adopted');
  const corrupt = join(dir, 'corrupt.json');
  writeFileSync(corrupt, '{"issuer": "http://127.0.0.1:3987/", clie', {mode: 0o600});
  assert.throws(() => createOAuth({...options, stateFile: corrupt}), SyntaxError, 'corrupt grant store must fail fast, not start empty');
  rmSync(dir, {recursive: true, force: true});
});

test('cross-client revoke is a no-op; kinds and clients are bound to their tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const stateFile = join(dir, 'oauth.json');
  const {createOAuth} = await import('../mcp-server/oauth.mjs');
  const issuer = 'http://127.0.0.1:3987';
  const now = Math.floor(Date.now() / 1000);
  const row = kind => ({clientId: 'c-a', kind, expires: now + 600, resource: issuer + '/mcp', scopes: ['room']});
  writeFileSync(stateFile, JSON.stringify({
    issuer: issuer + '/',
    clients: {'c-a': {client_id: 'c-a', redirect_uris: [CALLBACK]}, 'c-b': {client_id: 'c-b', redirect_uris: [CALLBACK]}},
    tokens: {[hash('tok-a')]: row('access'), [hash('ref-a')]: row('refresh')},
    approvedClients: {'c-a': now},
  }), {mode: 0o600});
  const oauth = createOAuth({issuer, stateFile, adminToken: ADMIN});
  await oauth.provider.revokeToken({client_id: 'c-b'}, {token: 'tok-a'});
  assert.ok(await oauth.provider.verifyAccessToken('tok-a'), 'other client revoke must not delete');
  await assert.rejects(oauth.provider.exchangeRefreshToken({client_id: 'c-a'}, 'tok-a'), /Invalid refresh token/, 'access token cannot refresh');
  await assert.rejects(oauth.provider.exchangeRefreshToken({client_id: 'c-b'}, 'ref-a'), /Invalid refresh token/, 'wrong client cannot refresh');
  await oauth.provider.revokeToken({client_id: 'c-a'}, {token: 'tok-a'});
  await assert.rejects(oauth.provider.verifyAccessToken('tok-a'), 'owner revoke works');
  rmSync(dir, {recursive: true, force: true});
});

test('concurrent code exchange and concurrent refresh replay each succeed exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const app = await liveApp(join(dir, 'oauth.json'));
  try {
    const authz = await beginAuthorization(app);
    const code = await approvedCode(app, authz);
    const race = await Promise.all([
      fetch(app.origin + '/token', exchange(app, authz.client, authz.verifier, code)),
      fetch(app.origin + '/token', exchange(app, authz.client, authz.verifier, code)),
    ]);
    assert.deepEqual(race.map(r => r.status).sort(), [200, 400], 'single-use authorization code under concurrency');
    const tokens = await race.find(r => r.status === 200).json();
    const refresh = form({client_id: authz.client.client_id, grant_type: 'refresh_token', refresh_token: tokens.refresh_token, resource: app.origin + '/mcp'});
    const dup = await Promise.all([fetch(app.origin + '/token', refresh), fetch(app.origin + '/token', refresh)]);
    assert.deepEqual(dup.map(r => r.status).sort(), [200, 400], 'rotating refresh token cannot be double-spent');
  } finally { await app.close(); rmSync(dir, {recursive: true, force: true}); }
});

test('rotation and grants survive restart; spent refresh stays spent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const stateFile = join(dir, 'oauth.json');
  const app = await liveApp(stateFile);
  let tokens, oldRefresh, clientId, freshAccess, freshRefresh;
  try {
    const authz = await beginAuthorization(app);
    clientId = authz.client.client_id;
    const code = await approvedCode(app, authz);
    tokens = await (await fetch(app.origin + '/token', exchange(app, authz.client, authz.verifier, code))).json();
    oldRefresh = tokens.refresh_token;
    const renewed = await (await fetch(app.origin + '/token', form({client_id: clientId, grant_type: 'refresh_token', refresh_token: oldRefresh, resource: app.origin + '/mcp'}))).json();
    assert.ok(renewed.access_token, 'rotation issued fresh pair: ' + JSON.stringify(renewed));
    freshAccess = renewed.access_token; freshRefresh = renewed.refresh_token;
  } finally { await app.close(); }
  // Simulated process restart re-reading the same private file.
  const {createOAuth} = await import('../mcp-server/oauth.mjs');
  const restored = createOAuth({issuer: app.origin, stateFile, adminToken: ADMIN});
  assert.ok(await restored.provider.verifyAccessToken(freshAccess), 'renewed access persisted through save()');
  await assert.rejects(restored.provider.exchangeRefreshToken({client_id: clientId}, oldRefresh), /Invalid refresh token/, 'spent refresh dead after restart');
  const again = await restored.provider.exchangeRefreshToken({client_id: clientId}, freshRefresh);
  assert.ok(again.access_token, 'renewed refresh usable after restart');
  rmSync(dir, {recursive: true, force: true});
});

test('unapproved and approved-but-unclaimed flows expire on restart; client registration persists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const stateFile = join(dir, 'oauth.json');
  const app = await liveApp(stateFile);
  let authz, approvalPath;
  try {
    authz = await beginAuthorization(app);
    approvalPath = authz.approvalPath;
    assert.match(await (await fetch(app.origin + approvalPath)).text(), /等待本机确认/);
    assert.match(await (await fetch(app.origin + approvalPath)).text(), /等待本机确认/, 'repeated viewing does not consume the request');
    await fetch(app.origin + '/oauth/local-approve/' + approvalPath.split('/').at(-1), {method: 'POST', headers: {Authorization: 'Bearer ' + ADMIN}});
  } finally { await app.close(); }
  const {createOAuth} = await import('../mcp-server/oauth.mjs');
  const restored = createOAuth({issuer: app.origin, stateFile, adminToken: ADMIN});
  const app2 = await attach(restored); // fresh port avoids stale keep-alive sockets
  try {
    assert.equal((await fetch(app2.origin + approvalPath)).status, 410, 'approved-pending state dies with the process');
    assert.ok(await restored.provider.clientsStore.getClient(authz.client.client_id), 'DCR client persisted');
  } finally { await app2.close(); rmSync(dir, {recursive: true, force: true}); }
});

test('authorization endpoint rate-limits a flooding client after the first hundred requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-oauth-'));
  const app = await liveApp(join(dir, 'oauth.json'));
  try {
    const client = await (await fetch(app.origin + '/register', jsonReq({redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', scope: 'room'}))).json();
    const verifier = 'w'.repeat(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const statuses = [];
    for (let i = 0; i < 102; i++) {
      const params = new URLSearchParams({client_id: client.client_id, response_type: 'code', redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', scope: 'room', state: 's' + i, resource: app.origin + '/mcp'});
      statuses.push((await fetch(app.origin + '/authorize?' + params, {redirect: 'manual'})).status);
    }
    assert.equal(statuses.slice(0, 100).every(x => x === 302), true, 'first hundred authorize requests redirect to approval');
    assert.ok(statuses.slice(100).every(x => x === 429), 'flood beyond the cap is refused with a rate limit: got ' + statuses.slice(100).join(','));
    const over = await fetch(app.origin + '/authorize?' + (() => { const p = new URLSearchParams({client_id: client.client_id, response_type: 'code', redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', scope: 'room', state: 'late', resource: app.origin + '/mcp'}); return p; })(), {redirect: 'manual'});
    assert.match(await over.text(), /too_many_requests/);
  } finally { await app.close(); rmSync(dir, {recursive: true, force: true}); }
});

