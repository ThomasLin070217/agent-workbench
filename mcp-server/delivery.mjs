import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync, lstatSync } from 'node:fs';
import { dirname } from 'node:path';

// Commit an intent before calling SharedNet. A crash or lost result must never
// turn an uncertain write into an automatic second dispatch.
export function createDeliveryLedger(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { closeSync(openSync(path, 'wx', 0o600)); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Delivery ledger must be a private user-owned regular file');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS delivery (
      scope TEXT NOT NULL, request_id TEXT NOT NULL, body_hash TEXT NOT NULL,
      status TEXT NOT NULL, result TEXT, PRIMARY KEY(scope, request_id));`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(delivery)').all().map(({ name }) => name));
    if (!columns.has('task_id')) {
      db.exec('ALTER TABLE delivery ADD COLUMN task_id TEXT');
    }
    if (!columns.has('executor')) db.exec("ALTER TABLE delivery ADD COLUMN executor TEXT NOT NULL DEFAULT 'headless'");
    if (!columns.has('project_target')) db.exec('ALTER TABLE delivery ADD COLUMN project_target TEXT');
    if (!columns.has('thread_target')) db.exec('ALTER TABLE delivery ADD COLUMN thread_target TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS delivery_task ON delivery(scope,task_id); COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const select = db.prepare('SELECT body_hash,status,result,executor,project_target,thread_target FROM delivery WHERE scope=? AND request_id=?');
  const insert = db.prepare("INSERT INTO delivery(scope,request_id,body_hash,status,task_id,executor,project_target,thread_target) VALUES (?,?,?,'pending',?,?,?,?)");
  const update = db.prepare("UPDATE delivery SET status='sent',result=? WHERE scope=? AND request_id=? AND status='pending'");
  const byTask = db.prepare('SELECT request_id,status,result,project_target,thread_target FROM delivery WHERE scope=? AND task_id=? LIMIT 2');
  const byRequest = db.prepare('SELECT request_id,status,result,project_target,thread_target FROM delivery WHERE scope=? AND task_id=? AND request_id=?');
  return {
    claim(scope, requestId, message, taskId = null, executor = 'headless', explicitExecutor = false, projectId = undefined, threadId = null) {
      const digest = createHash('sha256').update(message).digest('hex');
      const projectTarget = projectId === undefined ? null : JSON.stringify(projectId);
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = select.get(scope, requestId);
        if (row) {
          if (row.body_hash !== digest) throw new Error('request_id already belongs to a different message');
          if (explicitExecutor && row.executor !== executor) throw new Error('request_id already belongs to a different executor');
          if (row.project_target !== projectTarget) throw new Error('request_id already belongs to a different project target');
          if (row.thread_target !== threadId) throw new Error('request_id already belongs to a different thread target');
          if (row.status !== 'sent') throw new Error('Delivery is pending or uncertain. Read the Room to reconcile; do not resend with a new request_id.');
          db.exec('COMMIT');
          return { cached: true, result: row.result };
        }
        insert.run(scope, requestId, digest, taskId, executor, projectTarget, threadId);
        db.exec('COMMIT');
        return { cached: false };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    complete(scope, requestId, result) {
      if (update.run(result, scope, requestId).changes !== 1) throw new Error('Delivery checkpoint failed; inspect the Room before retrying');
    },
    find(scope, taskId, requestId) {
      return requestId ? byRequest.all(scope, taskId, requestId) : byTask.all(scope, taskId);
    },
    close() { db.close(); },
  };
}
