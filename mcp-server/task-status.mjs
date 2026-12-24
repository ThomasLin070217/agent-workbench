import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const taskIdPattern = '^TASK-[A-Za-z0-9-]{1,100}$';
export const requestIdPattern = '^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$';
const terminal = new Set(['completed', 'failed', 'cancelled', 'blocked']);
const threadIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const runFile = promisify(execFile);

function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function boundRoom({ manifestPath, instance, brain }) {
  const manifest = read(manifestPath);
  if (!instance || manifest?.instance !== instance || !brain || manifest.seats?.brain !== brain ||
      !manifest.rid || !manifest.seats.codex) return null;
  return manifest;
}

function readLegacy(taskId, sessionRoot, manifest) {
  let files;
  try { files = readdirSync(sessionRoot, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let latest;
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
    const record = read(join(sessionRoot, file.name));
    if (record?.agent !== 'codex' || record.room_id !== manifest.rid ||
        record.member_id !== manifest.seats.codex) continue;
    const run = record.task_runs?.[taskId];
    if (!Number.isFinite(run?.started_at) || (latest && latest.started_at >= run.started_at)) continue;
    latest = { ...run, native_session_id: record.native_session_id ?? null, workspace: record.workspace };
  }
  if (!latest) return null;
  const stale = latest.status === 'running' && Date.now() / 1000 - latest.heartbeat_at > 20;
  if (stale) return { ...latest, status: 'unknown', reason: 'heartbeat_lost',
    bridge_status: 'unknown', native_execution: 'unknown', evidence_source: 'legacy_adapter' };
  if (latest.status === 'running') return { ...latest, status: latest.last_event_at ? 'running' : 'starting',
    bridge_status: 'connected', native_execution: latest.last_event_at ? 'observed' : 'unknown', evidence_source: 'legacy_adapter' };
  return { ...latest, bridge_status: 'stopped', native_execution: latest.status === 'awaiting_review' ? 'completed' : 'unknown',
    evidence_source: 'legacy_adapter' };
}

export async function taskStatus(taskId, requestId, options, cancel = false) {
  if (typeof taskId !== 'string' || !new RegExp(taskIdPattern).test(taskId)) {
    throw new Error('task_id must be a TASK-… identifier');
  }
  if ((requestId !== undefined || cancel) &&
      (typeof requestId !== 'string' || !new RegExp(requestIdPattern).test(requestId))) {
    throw new Error('A valid request_id is required for cancellation and exact dispatch lookup');
  }
  const unknown = { task_id: taskId, status: 'unknown' };
  const room = boundRoom(options);
  if (!room) return unknown;
  const scope = JSON.stringify([room.instance, room.seats.brain]);
  const claims = options.ledger.find(scope, taskId, requestId);
  if (claims.length > 1) return { ...unknown, reason: 'multiple_dispatches_use_request_id' };
  if (!claims.length) {
    if (requestId !== undefined) return unknown;
    const legacy = readLegacy(taskId, options.sessionRoot, room);
    return legacy ? { ...unknown, ...legacy } : unknown;
  }
  const claim = claims[0];
  const key = createHash('sha256').update(scope).update('\0').update(claim.request_id).digest('hex');
  const path = join(options.sessionRoot, key + '.json');
  let record = read(path);
  const receipt = claim.result ? JSON.parse(claim.result).message : null;
  const valid = entry => entry?.schema === 'sharednet-codex-v1' && entry.instance === room.instance &&
    entry.room_id === room.rid && entry.brain === room.seats.brain && entry.member_id === room.seats.codex &&
    entry.task_id === taskId && entry.request_id === claim.request_id &&
    (claim.project_target ?? null) === (Object.hasOwn(entry, 'project_id') ? JSON.stringify(entry.project_id) : null) &&
    (claim.thread_target ?? null) === (entry.thread_id ?? null) &&
    (!claim.thread_target || !entry.native_session_id || entry.native_session_id === claim.thread_target) &&
    (!receipt || (receipt.id === entry.message_id && receipt.sequence === entry.delivery));
  if (record && !valid(record)) return { ...unknown, reason: 'dispatch_binding_mismatch' };

  const cancellation = join(options.sessionRoot, key + '.cancel');
  if (cancel && (!record || !terminal.has(record.status))) {
    mkdirSync(options.sessionRoot, { recursive: true, mode: 0o700 });
    try { closeSync(openSync(cancellation, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (record && !terminal.has(record.status) && Date.now() / 1000 - record.updated_at > (record.status === 'unknown' ? 10 : 20)) {
    try { await runFile('python3', [options.reconciler, 'reconcile', path], { timeout: 20000 }); }
    catch { /* The status below still reports uncertainty. */ }
    const refreshed = read(path);
    if (valid(refreshed)) record = refreshed;
  }
  if (!record) return {
    ...unknown, request_id: claim.request_id, delivery: receipt?.sequence ?? null,
    ...(claim.project_target != null ? {project_id: JSON.parse(claim.project_target)} : {}),
    ...(claim.thread_target ? {thread_id: claim.thread_target, conversation_mode: 'continue'} : {}),
    status: receipt?.mentions && !receipt.mentions.includes(room.seats.codex)
      ? 'blocked' : (claim.status === 'sent' ? 'delivered' : 'unknown'),
    bridge_status: 'not_observed', native_execution: 'not_observed',
    evidence_source: claim.status === 'sent' ? 'sharednet_receipt' : 'delivery_intent',
    ...(receipt?.mentions && !receipt.mentions.includes(room.seats.codex) ? { reason: 'codex_not_addressed' } : {}),
    last_event_at: receipt?.created_at ? Date.parse(receipt.created_at) / 1000 : null,
    ...(existsSync(cancellation) ? { cancel_requested: true } : {}),
  };

  const { schema, agent, instance, room_id, brain, member_id, harness_home, rollout_path,
    desktop_client_message_id, desktop_queue_id, project_assignment_client_id,
    project_assignment_queue_id, ...status } = record;
  if (!terminal.has(status.status) && Date.now() / 1000 - record.updated_at > 20) {
    Object.assign(status, { status: 'unknown', reason: 'bridge_contact_lost',
      native_execution: 'unknown', bridge_status: 'unknown' });
  }
  const handoff = status.desktop_store_matches_default && threadIdPattern.test(status.native_session_id) &&
    ((status.executor === 'desktop' && (desktop_queue_id || project_assignment_queue_id)) ||
     (terminal.has(status.status) && status.turn_id && status.bridge_status !== 'connected'));
  const cancelRequested = existsSync(cancellation);
  return {
    ...status, desktop_url: handoff ? 'codex://threads/' + status.native_session_id : null,
    ...(status.desktop_store_matches_default && threadIdPattern.test(status.project_assignment_session_id)
      ? {project_assignment_url: 'codex://threads/' + status.project_assignment_session_id} : {}),
    ...(cancelRequested ? { cancel_requested: true } : {}),
    ...(cancelRequested && status.executor === 'desktop' && status.turn_id && !terminal.has(status.status)
      ? { cancel_requires_desktop: true } : {}),
  };
}
