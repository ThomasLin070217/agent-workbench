import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import express from 'express';
import { mcpAuthRouter, createOAuthMetadata } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError, InvalidScopeError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const scope = 'room';
const now = () => Math.floor(Date.now() / 1000);
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const callbackAllowed = value => {
  try {
    const u = new URL(value);
    return u.origin === 'https://chatgpt.com' && !u.search && !u.hash &&
      (u.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(u.pathname));
  } catch { return false; }
};

export function createOAuth({ issuer, stateFile, adminToken }) {
  const base = new URL(issuer);
  if (base.pathname !== '/' || base.search || base.hash || base.username || base.password ||
      (base.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(base.hostname))) throw new Error('Invalid OAuth issuer');
  const resource = new URL('/mcp', base).href;
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  if (existsSync(stateFile)) {
    const st = lstatSync(stateFile);
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077) throw new Error('OAuth state must be a private user-owned regular file');
  }
  const db = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { issuer: base.href, clients: {}, tokens: {}, approvedClients: {} };
  if (db.issuer !== base.href) throw new Error('OAuth issuer changed; configure a separate state file');
  db.approvedClients ||= {};
  for (const grant of Object.values(db.tokens)) if (grant.expires > now() && Object.hasOwn(db.clients, grant.clientId)) db.approvedClients[grant.clientId] ||= now();
  const save = () => {
    const tmp = stateFile + '.' + random() + '.tmp';
    writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    renameSync(tmp, stateFile);
  };
  // Pending approvals/codes deliberately expire on restart. Existing grants persist.
  const pending = new Map(), codes = new Map();
  const clean = () => {
    for (const m of [pending, codes]) for (const [key, value] of m) if (value.expires <= now()) m.delete(key);
    for (const [key, value] of Object.entries(db.tokens)) if (value.expires <= now()) delete db.tokens[key];
  };
  const assertResource = value => { if (value && value.href !== resource) throw new InvalidGrantError('Wrong resource'); };
  const assertScopes = scopes => { if (scopes?.some(s => s !== scope)) throw new InvalidScopeError('Only room scope is supported'); };
  const issue = clientId => {
    clean();
    const access = random(), refresh = random();
    db.tokens[hash(access)] = { clientId, kind: 'access', expires: now() + 3600, resource, scopes: [scope] };
    db.tokens[hash(refresh)] = { clientId, kind: 'refresh', expires: now() + 30 * 86400, resource, scopes: [scope] };
    save();
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope };
  };
  const getCode = (client, code) => {
    const row = codes.get(hash(code));
    if (!row || row.clientId !== client.client_id || row.expires <= now()) throw new InvalidGrantError('Invalid or expired authorization code');
    return row;
  };
  const provider = {
    clientsStore: {
      getClient: id => Object.hasOwn(db.clients, id) ? db.clients[id] : undefined,
      registerClient: client => {
        if (!client.redirect_uris?.length || !client.redirect_uris.every(callbackAllowed)) throw new InvalidClientMetadataError('Only ChatGPT callbacks are allowed');
        // Anonymous DCR drafts must not permanently consume the client quota.
        const drafts = Object.values(db.clients).filter(c => !db.approvedClients[c.client_id]).sort((a,b) => (a.client_id_issued_at || 0) - (b.client_id_issued_at || 0));
        while (Object.keys(db.clients).length >= 100 && drafts.length) delete db.clients[drafts.shift().client_id];
        if (Object.keys(db.clients).length >= 100) throw new InvalidClientMetadataError('Approved client limit reached');
        assertScopes(client.scope?.split(' '));
        db.clients[client.client_id] = client;
        save();
        return client;
      },
    },
    authorize: async (client, params, res) => {
      assertResource(params.resource); assertScopes(params.scopes); clean();
      if (!callbackAllowed(params.redirectUri) || !client.redirect_uris.includes(params.redirectUri)) throw new InvalidRequestError('Invalid callback');
      if (pending.size >= 100) throw new InvalidRequestError('Too many pending requests');
      const id = random();
      pending.set(id, { clientId: client.client_id, ...params, expires: now() + 600, approved: false });
      res.redirect('/oauth/approval/' + id);
    },
    challengeForAuthorizationCode: async (client, code) => getCode(client, code).codeChallenge,
    exchangeAuthorizationCode: async (client, code, _verifier, redirectUri, requestedResource) => {
      const row = getCode(client, code);
      assertResource(requestedResource);
      if (redirectUri !== row.redirectUri) throw new InvalidGrantError('Callback mismatch');
      codes.delete(hash(code));
      return issue(client.client_id);
    },
    exchangeRefreshToken: async (client, token, scopes, requestedResource) => {
      assertResource(requestedResource); assertScopes(scopes);
      const row = db.tokens[hash(token)];
      if (!row || row.kind !== 'refresh' || row.clientId !== client.client_id || row.expires <= now()) throw new InvalidGrantError('Invalid refresh token');
      delete db.tokens[hash(token)];
      return issue(client.client_id);
    },
    verifyAccessToken: async token => {
      const row = db.tokens[hash(token)];
      if (!row || row.kind !== 'access' || row.expires <= now() || row.resource !== resource) throw new InvalidTokenError('Invalid access token');
      return { token, clientId: row.clientId, scopes: row.scopes, expiresAt: row.expires, resource: new URL(resource) };
    },
    revokeToken: async (client, request) => {
      const key = hash(request.token);
      if (db.tokens[key]?.clientId === client.client_id) { delete db.tokens[key]; save(); }
    },
  };
  const options = { provider, issuerUrl: base, resourceServerUrl: new URL(resource), scopesSupported: [scope], resourceName: 'SharedNet 本地', clientRegistrationOptions: { clientSecretExpirySeconds: 0 } };
  const router = express.Router();
  router.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({ ...createOAuthMetadata(options), authorization_response_iss_parameter_supported: true }));
  router.use(mcpAuthRouter(options));
  router.get('/oauth/approval/:id', (req, res) => {
    const row = pending.get(req.params.id);
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
    if (!row || row.expires <= now()) return res.status(410).send('授权已过期，请从 ChatGPT 重新连接。');
    if (row.approved) {
      pending.delete(req.params.id);
      const code = random(); codes.set(hash(code), { ...row, expires: now() + 300 });
      const redirect = new URL(row.redirectUri);
      redirect.searchParams.set('code', code); redirect.searchParams.set('iss', base.href);
      if (row.state) redirect.searchParams.set('state', row.state);
      return res.redirect(redirect.href);
    }
    res.set('Refresh', '3');
    res.type('html').send(`<!doctype html><html lang="zh"><meta charset="utf-8"><title>SharedNet 本机授权</title><h1>等待本机确认</h1><p>此连接可读取当前 Room，并向本机 Agent 派发任务。</p><p>请在本机确认以下请求。确认后本页自动返回 ChatGPT。</p><code>${req.params.id}</code></html>`);
  });
  // Only the existing local admin credential can approve; no browser GET grants access.
  router.post('/oauth/local-approve/:id', (req, res) => {
    if (req.headers.origin || !equal(req.headers.authorization || '', 'Bearer ' + adminToken)) return res.sendStatus(401);
    const row = pending.get(req.params.id);
    if (!row || row.expires <= now()) return res.sendStatus(410);
    if (!Object.hasOwn(db.clients, row.clientId)) return res.sendStatus(410);
    row.approved = true;
    db.approvedClients[row.clientId] = now(); save();
    res.json({ approved: true, client_id: row.clientId, redirect_uri: row.redirectUri });
  });
  return { router, provider, resource, challenge: `Bearer resource_metadata="${base.origin}/.well-known/oauth-protected-resource/mcp", scope="${scope}"` };
}
