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
  const select = db.prepare('SELECT body_hash,status,result FROM delivery WHERE scope=? AND request_id=?');
  const insert = db.prepare("INSERT INTO delivery VALUES (?,?,?,'pending',NULL)");
  const update = db.prepare("UPDATE delivery SET status='sent',result=? WHERE scope=? AND request_id=? AND status='pending'");
  return {
    claim(scope, requestId, message) {
      const digest = createHash('sha256').update(message).digest('hex');
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = select.get(scope, requestId);
        if (row) {
          if (row.body_hash !== digest) throw new Error('request_id already belongs to a different message');
          if (row.status !== 'sent') throw new Error('Delivery is pending or uncertain. Read the Room to reconcile; do not resend with a new request_id.');
          db.exec('COMMIT');
          return { cached: true, result: row.result };
        }
        insert.run(scope, requestId, digest);
        db.exec('COMMIT');
        return { cached: false };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    complete(scope, requestId, result) {
      if (update.run(result, scope, requestId).changes !== 1) throw new Error('Delivery checkpoint failed; inspect the Room before retrying');
    },
    close() { db.close(); },
  };
}
