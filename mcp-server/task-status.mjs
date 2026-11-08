import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const taskIdPattern = '^TASK-[A-Za-z0-9-]{1,100}$';

export function readTaskStatus(taskId, { manifestPath, sessionRoot, instance, brain }) {
  if (typeof taskId !== 'string' || !new RegExp(taskIdPattern).test(taskId)) {
    throw new Error('task_id must be a TASK-… identifier');
  }
  const unknown = { task_id: taskId, status: 'unknown' };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return unknown;
    throw error;
  }
  if (!instance || manifest.instance !== instance || !brain || manifest.seats?.brain !== brain ||
      !manifest.rid || !manifest.seats.codex) return unknown;

  let files;
  try {
    files = readdirSync(sessionRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return unknown;
    throw error;
  }
  let latest;
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
    let record;
    try {
      record = JSON.parse(readFileSync(join(sessionRoot, file.name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
    if (record?.agent !== 'codex' || record.room_id !== manifest.rid ||
        record.member_id !== manifest.seats.codex) continue;
    const run = record.task_runs?.[taskId];
    if (!Number.isFinite(run?.started_at) || (latest && latest.started_at >= run.started_at)) continue;
    latest = { ...run, native_session_id: record.native_session_id ?? null };
  }
  if (!latest) return unknown;
  const stale = latest.status === 'running' && Date.now() / 1000 - latest.heartbeat_at > 20;
  return {
    task_id: taskId,
    ...latest,
    ...(stale ? { status: 'unknown', reason: 'heartbeat_lost' } : {}),
  };
}
