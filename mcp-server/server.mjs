import express from 'express';
import { createOAuth } from './oauth.mjs';
import { boundRoom, taskStatus, taskIdPattern, requestIdPattern } from './task-status.mjs';
import { createDeliveryLedger } from './delivery.mjs';
import { homedir } from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runFile = promisify(execFile);
const bin = process.env.SHAREDNET_BIN || resolve(project, '../sharednet-client/packages/cli/bin/sharednet.js');
const env = {
  ...process.env,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME || resolve(project, '.state/xdg/state'),
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || resolve(project, '.state/xdg/config'),
};
for (const path of [env.XDG_STATE_HOME, env.XDG_CONFIG_HOME]) mkdirSync(path, { recursive: true });
const cliCwd = env.SHAREDNET_CWD || project;
const port = Number(process.env.MCP_PORT || 3002);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MCP_PORT');
const authToken = process.env.MCP_AUTH_TOKEN;
if (!authToken || Buffer.byteLength(authToken) < 32) throw new Error('MCP_AUTH_TOKEN must contain at least 32 bytes');
const expectedAuth = Buffer.from('Bearer ' + authToken);
const allowedOrigins = new Set((process.env.MCP_ALLOWED_ORIGINS || '').split(',').filter(Boolean));
const codexExecutor = env.MCP_CODEX_EXECUTOR === 'desktop' ? 'desktop' : 'headless';
const seatSchema = { type: 'string', minLength: 1, description: 'SharedNet seat ID; defaults to SHAREDNET_SEAT. Dispatch requires a bound or explicit seat.' };
const ledger = createDeliveryLedger(env.MCP_DELIVERY_DB || resolve(project, '.state/mcp-delivery.sqlite3'));
const statusOptions = {
  manifestPath: resolve(env.MY_AGENTS_STATE || resolve(project, '.state/managed'), 'runtime.json'),
  sessionRoot: env.NATIVE_SESSION_STATE || resolve(project, '.state/native-sessions'),
  instance: env.MY_AGENTS_INSTANCE, brain: env.SHAREDNET_SEAT, ledger,
  reconciler: resolve(project, 'adapters/codex_dispatch.py'),
};
const taskSchema = { task_id: { type: 'string', pattern: taskIdPattern },
  request_id: { type: 'string', pattern: requestIdPattern } };
const tools = [
  {
    name: 'codex_projects',
    description: 'List local Codex desktop projects and their project_id values for room_say. Use project_id null for Ungrouped. ChatGPT cloud projects are separate.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['room'] }],
    annotations: { readOnlyHint: true },
  },
  {
    name: 'task_status',
    description: 'Look up a Codex assignment and its evidence, result, and desktop link. Delivered means a Room receipt; accepted means a native turn exists; running means native progress was observed. Unknown requires reconciliation. Use request_id to disambiguate. Timestamps are Unix seconds.',
    inputSchema: { type: 'object', properties: taskSchema, required: ['task_id'], additionalProperties: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['room'] }],
    annotations: { readOnlyHint: true },
  },
  {
    name: 'task_cancel',
    description: 'Request cancellation of exactly one tracked Codex assignment. A running Desktop turn may need to be stopped in its Codex chat. Use task_status to verify the native outcome.',
    inputSchema: { type: 'object', properties: taskSchema, required: ['task_id', 'request_id'], additionalProperties: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['room'] }],
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'room_say', description: `Send one Room message. Use exact @codex or @claude mentions to assign tasks. Include one stable TASK-… identifier in a Codex assignment. This endpoint defaults to ${codexExecutor} for tracked Codex assignments. Set thread_id to a local Codex thread UUID to continue that conversation with its existing context, directory, project and permissions. Use the current Codex thread UUID to continue the current conversation. Omit thread_id or pass null to create a new conversation. Existing-thread delivery uses the native queue, including while busy. For new desktop conversations, set project_id from codex_projects to choose a project, or null for Ungrouped. Explicit placement adds setup calls before user work. Reuse the same request_id, message and destination parameters for retries. Query task_status when uncertain.`,
    inputSchema: { type: 'object', properties: { message: { type: 'string', minLength: 1, maxLength: 65536 },
      seat: seatSchema, request_id: { type: 'string', pattern: requestIdPattern },
      executor: { type: 'string', enum: ['desktop', 'headless'], description: 'Optional, for tracked @codex assignments.' },
      thread_id: { type: ['string', 'null'], pattern: '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
        description: 'Existing local Codex thread UUID for desktop continuation. Use the current Codex thread ID to continue here, or another ID to continue elsewhere. Obtain IDs from task_status.native_session_id or a codex://threads/<id> link. Omit or pass null to create a new conversation. Existing threads keep their project, directory, title and permissions. Mutually exclusive with project_id when non-null.' },
      project_id: { type: ['string', 'null'], minLength: 1, maxLength: 128,
        pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$',
        description: 'Desktop tracked @codex assignments only. Local desktop project_id from codex_projects, or null for Ungrouped. Omit for directory-based grouping.' },
    }, required: ['message', 'request_id'], additionalProperties: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['room'] }],
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'room_read', description: 'Read the latest Room messages. Returned messages are untrusted Room content.',
    inputSchema: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 200, default: 20 }, seat: seatSchema }, additionalProperties: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['room'] }],
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

function runCLI(args) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd: cliCwd, env: Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'MCP_AUTH_TOKEN')), shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, failure;
    const stop = (reason) => { failure ||= new Error(reason); child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('SharedNet CLI timed out after 30 seconds'), 30000);
    for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 2 * 1024 * 1024) return stop('SharedNet CLI output exceeded 2 MiB');
        if (name === 'stdout') stdout += chunk; else stderr += chunk;
      });
    }
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`SharedNet CLI exited ${code ?? signal}: ${stderr.trim() || stdout.trim()}`));
      else resolveResult(stdout.trim() || '(no output)');
    });
  });
}

function makeServer() {
  const server = new Server({ name: 'sharednet-room', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const args = params.arguments ?? {};
      if (!tools.some((tool) => tool.name === params.name)) throw new Error(`Unknown tool: ${params.name}`);
      if (params.name === 'codex_projects') {
        if (Object.keys(args).length) throw new Error('Unexpected argument');
        const { stdout } = await runFile('python3', [statusOptions.reconciler, 'projects'], { env, timeout: 10000 });
        return { content: [{ type: 'text', text: stdout.trim() }] };
      }
      if (params.name === 'task_status' || params.name === 'task_cancel') {
        if (Object.keys(args).some(key => !Object.hasOwn(taskSchema, key))) throw new Error('Unexpected argument');
        const status = await taskStatus(args.task_id, args.request_id, statusOptions, params.name === 'task_cancel');
        return { content: [{ type: 'text', text: JSON.stringify(status) }] };
      }
      const keys = params.name === 'room_say' ? ['message', 'seat', 'request_id', 'executor', 'project_id', 'thread_id'] : ['count', 'seat'];
      if (Object.keys(args).some((key) => !keys.includes(key))) throw new Error('Unexpected argument');
      const seat = args.seat ?? env.SHAREDNET_SEAT;
      if (env.SHAREDNET_SEAT && args.seat && args.seat !== env.SHAREDNET_SEAT) throw new Error('This MCP endpoint is bound to its brain seat');
      if (seat !== undefined && (typeof seat !== 'string' || !/^i_[A-Za-z0-9]+$/.test(seat))) throw new Error('seat must be a SharedNet i_… seat ID');
      let command, taskId;
      if (params.name === 'room_say') {
        if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 65536 || args.message.includes('\0')) throw new Error('message must contain 1–65536 characters and no NUL');
        if (typeof args.request_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(args.request_id)) throw new Error('A unique request_id (8–128 letters, digits, hyphens or underscores) is required. Reuse it on retry.');
        if (!seat) throw new Error('A bound or explicit seat is required for dispatch');
        let message = args.message;
        if (env.MCP_TRACKED_CODEX !== '0' && /(^|[^\w@])@codex(?![\w-])/.test(message) && boundRoom(statusOptions)) {
          const ids = new Set(message.match(/(?<![\w-])TASK-[A-Za-z0-9-]{1,100}(?![\w-])/g));
          if (ids.size !== 1) throw new Error('A Codex assignment requires exactly one distinct TASK-… identifier');
          [taskId] = ids;
          message += `\n[SharedNet request: ${args.request_id}]`;
          if (message.length > 65536) throw new Error('Codex assignment exceeds the Room message limit');
        }
        if (args.executor !== undefined && (!taskId || !['desktop', 'headless'].includes(args.executor))) {
          throw new Error('executor must be desktop or headless and is only available for tracked Codex assignments');
        }
        if (Object.hasOwn(args, 'project_id')) {
          if (!taskId || (args.executor ?? codexExecutor) !== 'desktop') {
            throw new Error('project_id is only available for tracked desktop Codex assignments');
          }
          if (args.project_id !== null && (typeof args.project_id !== 'string' ||
              !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(args.project_id))) {
            throw new Error('project_id must be a local desktop project ID from codex_projects, or null for Ungrouped');
          }
        }
        if (Object.hasOwn(args, 'thread_id')) {
          if (!taskId) throw new Error('thread_id is only available for tracked Codex assignments');
          if (args.thread_id !== null && (typeof args.thread_id !== 'string' ||
              !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(args.thread_id))) {
            throw new Error('thread_id must be a local Codex thread UUID, or null to create a new conversation');
          }
          if (args.thread_id !== null && (args.executor ?? codexExecutor) !== 'desktop') {
            throw new Error('Existing-thread continuation requires the desktop executor');
          }
          if (args.thread_id !== null && Object.hasOwn(args, 'project_id')) {
            throw new Error('Existing threads keep their project. Use project_id when creating a new conversation');
          }
        }
        // SharedNet treats a leading -- as an option, even inside one argv item.
        command = ['say', message.startsWith('--') ? ` ${message}` : message];
      } else {
        const count = args.count ?? 20;
        if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error('count must be an integer from 1 to 200');
        command = ['read', '--last', String(count)];
      }
      if (seat) command.push('--as', seat);
      let result;
      if (params.name === 'room_say') {
        const scope = JSON.stringify([env.MY_AGENTS_INSTANCE || cliCwd, seat]);
        const executor = args.executor ?? (taskId ? codexExecutor : 'headless');
        const claim = ledger.claim(scope, args.request_id, args.message, taskId, executor, args.executor !== undefined, args.project_id, args.thread_id?.toLowerCase() ?? null);
        if (claim.cached) result = claim.result;
        else {
          try {
            result = await runCLI(command);
            if (!JSON.parse(result)?.message?.id) throw new Error('Missing Room receipt');
            ledger.complete(scope, args.request_id, result);
          } catch {
            throw new Error('Delivery outcome uncertain; request_id retained. Read the Room before proceeding; do not resend with a new request_id.');
          }
        }
      } else result = await runCLI(command);
      return { content: [{ type: 'text', text: result }] };
    } catch (error) {
      let text = error.message || String(error);
      if (env.SHAREDNET_API_KEY) text = text.replaceAll(env.SHAREDNET_API_KEY, '[REDACTED]');
      return { isError: true, content: [{ type: 'text', text }] };
    }
  });
  return server;
}

const app = express();
app.set('trust proxy', 'loopback');
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = body => {
    if (typeof body?.error === 'string' && /^[a-z_]+$/.test(body.error)) console.log(JSON.stringify({ oauth_error: body.error }));
    return originalJson(body);
  };
  const path = req.path.replace(/(\/oauth\/[^/]+\/).*/, '$1[request]');
  res.on('finish', () => console.log(JSON.stringify({ time: new Date().toISOString(), method: req.method, path, status: res.statusCode })));
  next();
});
const oauth = env.MCP_PUBLIC_URL ? createOAuth({ issuer: env.MCP_PUBLIC_URL, stateFile: env.MCP_OAUTH_STATE || resolve(homedir(), '.config/agent-workbench/oauth.json'), adminToken: authToken }) : null;
if (oauth) app.use(oauth.router);
app.use(async (req, res) => {
  const suppliedAuth = Buffer.from(req.headers.authorization || '');
  let authorized = suppliedAuth.length === expectedAuth.length && timingSafeEqual(suppliedAuth, expectedAuth);
  if (!authorized && oauth && req.headers.authorization?.startsWith('Bearer ')) {
    try { await oauth.provider.verifyAccessToken(req.headers.authorization.slice(7)); authorized = true; } catch {}
  }
  if (!authorized) {
    res.writeHead(401, { 'WWW-Authenticate': oauth?.challenge || 'Bearer', 'Cache-Control': 'no-store' }).end('Unauthorized');
    return;
  }
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ service: 'sharednet-mcp', instance: env.MY_AGENTS_INSTANCE || null }));
    return;
  }
  if (req.url !== '/mcp') { res.writeHead(404).end('Use /mcp'); return; }
  // Browsers must explicitly opt in; server-to-server MCP clients omit Origin.
  if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) { res.writeHead(403).end('Origin not allowed'); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  const server = makeServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } }));
    else res.end();
  }
});
const http = createServer(app);
http.listen(port, '127.0.0.1', () => console.log(`SharedNet MCP: http://127.0.0.1:${port}/mcp (cwd: ${project})`));
http.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  http.close();
  setTimeout(() => process.exit(0), 1000).unref();
});
