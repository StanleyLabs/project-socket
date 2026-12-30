// Tries to take an exclusive SQLite lock and reports the outcome to its parent.
// On success it holds the lock until it is killed or its parent goes away.
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const file = process.argv[2];
let db;

const start = performance.now();
try {
  db = new DatabaseSync(file, { timeout: 0 });
  // In exclusive mode SQLite keeps the lock after the transaction commits.
  db.exec('PRAGMA locking_mode = EXCLUSIVE');
  db.exec('BEGIN EXCLUSIVE');
  db.exec('COMMIT');
  const elapsedMs = performance.now() - start;
  // Touching the connection keeps it referenced, so it cannot be collected.
  process.on('disconnect', () => {
    db.close();
    process.exit(0);
  });
  process.send({ locked: true, elapsedMs });
} catch (error) {
  const elapsedMs = performance.now() - start;
  process.send({ locked: false, elapsedMs, errcode: error.errcode, message: String(error.message) }, () => {
    process.exit(0);
  });
}
