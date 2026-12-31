// Test helper for data-folder.test.ts. When run as its own process, it is a
// stand-in brain: it opens a data folder when told to, and reports back.
// Tests import the fixture builders from here, because only this file may
// use node:sqlite.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { DataFolderError, openDataFolder, type DataFolder } from '../src/data-folder.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The bytes of a database holding one table with one column and these rows. */
export function database(rows: SQLInputValue[], table = 'brain', column = 'brain_number'): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), 'brain-fixture-'));
  const file = path.join(folder, 'fixture.db');
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE ${table} (${column} INTEGER NOT NULL)`);
      const insert = db.prepare(`INSERT INTO ${table} (${column}) VALUES (?)`);
      for (const row of rows) insert.run(row);
    } finally {
      db.close();
    }
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

export const withNumber = (value: number | bigint) => database([value]);

/** The same database, with its header marked as write-ahead log format. */
export function walFormat(bytes: Buffer): Buffer {
  const copy = Buffer.from(bytes);
  copy[18] = 2;
  copy[19] = 2;
  return copy;
}

// ---------------------------------------------------------------------------
// Stand-in brain
// ---------------------------------------------------------------------------

const commandSchema = z.discriminatedUnion('cmd', [
  z.strictObject({ cmd: z.literal('open'), dir: z.string(), forget: z.boolean() }),
  z.strictObject({ cmd: z.literal('collectGarbage') }),
  z.strictObject({ cmd: z.literal('close') }),
]);

let held: DataFolder | undefined;

function send(message: object): void {
  process.send?.(message);
}

function open(dir: string, forget: boolean): object {
  const start = performance.now();
  try {
    const folder = openDataFolder(dir);
    const elapsedMs = performance.now() - start;
    // Dropping the handle leaves only the module's own reference to the lock.
    if (!forget) held = folder;
    return { kind: 'opened', brainNumber: folder.brainNumber, elapsedMs };
  } catch (error) {
    const elapsedMs = performance.now() - start;
    if (!(error instanceof DataFolderError)) throw error;
    return { kind: 'refused', code: error.code, message: error.message, elapsedMs };
  }
}

async function collectGarbage(): Promise<object> {
  const gc = globalThis.gc;
  if (!gc) throw new Error('Start the helper with --expose-gc');
  const witness = (() => new WeakRef({}))();
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  await new Promise((resolve) => setImmediate(resolve));
  return { kind: 'collected', collected: witness.deref() === undefined };
}

function runAsBrain(): void {
  process.on('disconnect', () => process.exit(0));

  process.on('message', (raw) => {
    const command = commandSchema.parse(raw);
    switch (command.cmd) {
      case 'open':
        send(open(command.dir, command.forget));
        break;
      case 'collectGarbage':
        void collectGarbage().then(send);
        break;
      case 'close':
        if (!held) throw new Error('No data folder is open');
        held.close();
        held = undefined;
        send({ kind: 'closed' });
        break;
    }
  });

  send({ kind: 'ready' });
}

if (import.meta.main) runAsBrain();
