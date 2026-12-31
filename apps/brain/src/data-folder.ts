// Owns the brain's data folder: one brain at a time, and the brain number.
//
// lock.db is locked first. brain.db is then locked as well, so deleting
// lock.db under a running brain does not let a second one in.
import {
  accessSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  renameSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { checkDataDir, isNetworkPath, networkPathMessage } from './config.ts';

const LOCK = 'lock.db';
const DATABASE = 'brain.db';
const TEMPORARY = 'brain.db-new';
/** All that an interrupted first start can leave behind. */
const FIRST_START_LEFTOVERS = new Set([LOCK, `${LOCK}-journal`, TEMPORARY]);
/** Desktop clutter that does not make a folder count as used. */
const SYSTEM_FILES = new Set(['.ds_store', 'desktop.ini', 'thumbs.db']);
/** SQLite would apply or delete these on opening, which would change the files. */
const SIDE_FILES = ['-journal', '-wal', '-shm'].map((suffix) => DATABASE + suffix);

const LOCK_RETRY_MS = 200;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

// The same limits as brainNumber in the protocol.
const brainNumberSchema = z.int().min(1);

export type DataFolderErrorCode =
  | 'in_use'
  | 'missing_database'
  | 'damaged_database'
  | 'bad_brain_number'
  | 'damaged_lock'
  | 'unavailable';

export class DataFolderError extends Error {
  readonly code: DataFolderErrorCode;

  constructor(code: DataFolderErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DataFolderError';
    this.code = code;
  }
}

export type DataFolder = {
  /** The folder's real path, with links resolved. */
  readonly path: string;
  readonly brainNumber: number;
  /** Releases the folder. Safe to call more than once. */
  close(): void;
};

type Held = { lock: DatabaseSync; database: DatabaseSync };

// Lives as long as the process. If a connection were garbage collected,
// its lock would be released while the brain is still running.
const held = new Map<string, Held>();

/** Where we are working. Messages use the path the caller gave. */
type Place = { given: string; real: string };

const at = (place: Place, name: string) => path.join(place.real, name);

function inUse(place: Place): DataFolderError {
  return new DataFolderError(
    'in_use',
    `Another brain is already using the data folder "${place.given}". Stop that brain before starting this one.`,
  );
}

const UNTOUCHED = 'Nothing was changed. Restore the folder from a backup; starting over at 1 would make every body refuse this brain.';

function damaged(place: Place, why: string, cause?: unknown): DataFolderError {
  return new DataFolderError(
    'damaged_database',
    `${DATABASE} in the data folder "${place.given}" is damaged or unusable: ${why}. ${UNTOUCHED}`,
    { cause },
  );
}

function badNumber(place: Place, why: string): DataFolderError {
  return new DataFolderError(
    'bad_brain_number',
    `${DATABASE} in the data folder "${place.given}" has a bad brain number: ${why}. It must be one whole number of 1 or more. ${UNTOUCHED}`,
  );
}

function damagedLock(place: Place, cause?: unknown): DataFolderError {
  return new DataFolderError(
    'damaged_lock',
    `${LOCK} in the data folder "${place.given}" is damaged. It holds no information, but it is safe to delete only when no brain is running.`,
    { cause },
  );
}

function unavailable(given: string, why: string, cause?: unknown): DataFolderError {
  return new DataFolderError('unavailable', `Cannot use the data folder "${given}": ${why}.`, { cause });
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The primary SQLite result code, without its extended bits. */
function sqliteCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' ? code & 0xff : undefined;
}

const isBusy = (error: unknown) => sqliteCode(error) === SQLITE_BUSY || sqliteCode(error) === SQLITE_LOCKED;
const isCorrupt = (error: unknown) => sqliteCode(error) === SQLITE_CORRUPT || sqliteCode(error) === SQLITE_NOTADB;

function statIfPresent(target: string): Stats | undefined {
  return lstatSync(target, { throwIfNoEntry: false });
}

/** Finds the real path, creating the folder if needed. Reads none of its contents. */
function locate(given: string): Place {
  const refuseNetwork = (real: string) => {
    if (isNetworkPath(real)) throw new Error(networkPathMessage(given));
  };
  try {
    // Check the nearest existing parent first, so nothing is created on a mapped network drive.
    let existing = path.resolve(given);
    while (!statIfPresent(existing)) existing = path.dirname(existing);
    refuseNetwork(realpathSync.native(existing));
    mkdirSync(given, { recursive: true, mode: 0o700 });
    const real = realpathSync.native(given);
    refuseNetwork(real);
    return { given, real };
  } catch (error) {
    if (error instanceof Error && 'syscall' in error) throw unavailable(given, describe(error), error);
    throw error;
  }
}

/** SQLite quietly gives up the exclusive lock on a file it cannot write. */
function requireWritable(place: Place, name: string): void {
  try {
    accessSync(at(place, name), constants.R_OK | constants.W_OK);
  } catch (error) {
    throw unavailable(place.given, `${name} must be readable and writable`, error);
  }
}

function tryLock(target: string | URL): DatabaseSync {
  const db = new DatabaseSync(target, { timeout: 0 });
  try {
    // In exclusive mode SQLite keeps the lock after the transaction ends.
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    // These connections commit no data, so a journal on disk would only be litter.
    // Never write through them in this mode.
    db.exec('PRAGMA journal_mode = MEMORY');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Opens a connection that holds an exclusive lock until it is closed.
 *
 * When several processes try in the same instant, SQLite can turn all of them
 * away. A few retries at random moments let one win. The limit is short, so a
 * brain arriving later is still refused promptly.
 */
function lockExclusively(target: string | URL): DatabaseSync {
  const deadline = performance.now() + LOCK_RETRY_MS;
  for (;;) {
    try {
      return tryLock(target);
    } catch (error) {
      if (!isBusy(error) || performance.now() >= deadline) throw error;
      Atomics.wait(pause, 0, 0, 2 + Math.random() * 13);
    }
  }
}

function takeLock(place: Place): DatabaseSync {
  const stat = statIfPresent(at(place, LOCK));
  if (stat) {
    if (!stat.isFile()) throw damagedLock(place);
    requireWritable(place, LOCK);
  }
  let lock: DatabaseSync;
  try {
    lock = lockExclusively(at(place, LOCK));
  } catch (error) {
    if (isBusy(error)) throw inUse(place);
    if (isCorrupt(error)) throw damagedLock(place, error);
    throw unavailable(place.given, `could not lock ${LOCK} (${describe(error)})`, error);
  }
  try {
    if (lock.prepare('SELECT count(*) AS n FROM sqlite_schema').get()?.['n'] !== 0) throw damagedLock(place);
    return lock;
  } catch (error) {
    lock.close();
    if (isCorrupt(error)) throw damagedLock(place, error);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Reading brain.db
// ---------------------------------------------------------------------------

function checkHeader(place: Place, bytes: Buffer): void {
  if (bytes.length < 100 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw damaged(place, 'it is not a SQLite database');
  }
  if (bytes[18] !== 1 || bytes[19] !== 1) throw damaged(place, 'it uses an unexpected storage format');
  const declared = bytes.readUInt16BE(16);
  const pageSize = declared === 1 ? 65_536 : declared;
  if (pageSize < 512 || bytes.length % pageSize !== 0) throw damaged(place, 'its size is wrong');
  const pages = bytes.readUInt32BE(28);
  const countIsCurrent = pages !== 0 && bytes.readUInt32BE(24) === bytes.readUInt32BE(92);
  if (countIsCurrent && pages * pageSize !== bytes.length) throw damaged(place, 'its size is wrong');
}

function readNumber(place: Place, db: DatabaseSync): number {
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.['integrity_check'] !== 'ok') {
      throw damaged(place, 'it failed its integrity check');
    }
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'brain'").get();
    if (table?.['type'] !== 'table') throw damaged(place, 'the brain table is missing');
    const columns = db.prepare("SELECT name FROM pragma_table_info('brain')").all();
    if (!columns.some((column) => column['name'] === 'brain_number')) {
      throw damaged(place, 'the brain_number column is missing');
    }

    const select = db.prepare('SELECT brain_number AS value FROM brain LIMIT 2');
    select.setReadBigInts(true);
    const rows = select.all();
    if (rows.length !== 1) throw badNumber(place, rows.length === 0 ? 'it is missing' : 'there is more than one');
    const value = rows[0]?.['value'];
    if (typeof value !== 'bigint') throw badNumber(place, 'it is not a whole number');
    const parsed = brainNumberSchema.safeParse(Number(value));
    if (!parsed.success) throw badNumber(place, `${value} is out of range`);
    return parsed.data;
  } catch (error) {
    if (error instanceof DataFolderError) throw error;
    if (isBusy(error)) throw inUse(place);
    throw damaged(place, describe(error), error);
  }
}

/**
 * Checks brain.db from a copy in memory, so a bad file is never opened by
 * SQLite. Must run before this process locks brain.db: on Linux and macOS,
 * closing any handle to a file drops the process's locks on it.
 */
function inspect(place: Place, entries: string[]): void {
  // Some file systems ignore case, so SQLite could find BRAIN.DB-JOURNAL too.
  const side = entries.find((name) => SIDE_FILES.includes(name.toLowerCase()));
  if (side) throw damaged(place, `an unfinished change was left in ${side}`);
  if (!statIfPresent(at(place, DATABASE))?.isFile()) throw damaged(place, 'it is not an ordinary file');
  requireWritable(place, DATABASE);

  const bytes = readFileSync(at(place, DATABASE));
  checkHeader(place, bytes);
  const copy = new DatabaseSync(':memory:');
  try {
    try {
      copy.deserialize(bytes);
    } catch (error) {
      throw damaged(place, describe(error), error);
    }
    readNumber(place, copy);
  } finally {
    copy.close();
  }
}

/** Decides from the listing whether brain.db exists (true) or may be created (false). */
function hasDatabase(place: Place, entries: string[]): boolean {
  if (entries.includes(DATABASE)) return true;
  const relevant = entries.filter((name) => !SYSTEM_FILES.has(name.toLowerCase()));
  if (relevant.every((name) => FIRST_START_LEFTOVERS.has(name))) return false;
  throw new DataFolderError(
    'missing_database',
    `The data folder "${place.given}" has other files but no ${DATABASE}. A new brain starts only in a new or empty folder. ${UNTOUCHED}`,
  );
}

/**
 * Runs only when lock.db is missing. It can refuse, so that refusing creates
 * nothing, but it never allows a start: that is decided again under the lock.
 */
function refuseEarly(place: Place): void {
  const entries = readdirSync(place.real);
  if (entries.includes(LOCK)) return;
  try {
    if (hasDatabase(place, entries)) inspect(place, entries);
  } catch (error) {
    if (!(error instanceof DataFolderError)) throw error;
    // Another brain may have arrived meanwhile. If so, let the lock decide.
    if (!statIfPresent(at(place, LOCK))) throw error;
  }
}

// ---------------------------------------------------------------------------
// Creating and locking brain.db
// ---------------------------------------------------------------------------

function newDatabase(): Uint8Array {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE brain (brain_number INTEGER NOT NULL); INSERT INTO brain (brain_number) VALUES (1);');
    return db.serialize();
  } finally {
    db.close();
  }
}

/** Writes the whole database under a temporary name, then renames it into place. */
function createDatabase(place: Place): void {
  const temporary = at(place, TEMPORARY);
  const leftover = statIfPresent(temporary);
  if (leftover) {
    if (!leftover.isFile()) throw unavailable(place.given, `${TEMPORARY} is not an ordinary file`);
    rmSync(temporary);
  }
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, newDatabase());
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, at(place, DATABASE));
}

function lockDatabase(place: Place): { database: DatabaseSync; brainNumber: number } {
  // mode=rw opens an existing file only, so a vanished brain.db is never recreated empty.
  const target = pathToFileURL(at(place, DATABASE));
  target.searchParams.set('mode', 'rw');
  let database: DatabaseSync;
  try {
    database = lockExclusively(target);
  } catch (error) {
    if (isBusy(error)) throw inUse(place);
    if (isCorrupt(error)) throw damaged(place, describe(error), error);
    throw unavailable(place.given, `could not lock ${DATABASE} (${describe(error)})`, error);
  }
  try {
    // The number in use comes from the locked file.
    return { database, brainNumber: readNumber(place, database) };
  } catch (error) {
    database.close();
    throw error;
  }
}

function release({ lock, database }: Held): void {
  database.close();
  lock.close();
}

/** Takes the data folder for this process, or throws without starting. */
export function openDataFolder(dir: string): DataFolder {
  const place = locate(checkDataDir(dir));
  if (held.has(place.real)) throw inUse(place);

  let entry: Held;
  let brainNumber: number;
  try {
    if (!statIfPresent(at(place, LOCK))) refuseEarly(place);
    const lock = takeLock(place);
    try {
      const entries = readdirSync(place.real);
      if (hasDatabase(place, entries)) inspect(place, entries);
      else createDatabase(place);
      const locked = lockDatabase(place);
      entry = { lock, database: locked.database };
      brainNumber = locked.brainNumber;
    } catch (error) {
      lock.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof DataFolderError) throw error;
    throw unavailable(place.given, describe(error), error);
  }

  held.set(place.real, entry);
  return {
    path: place.real,
    brainNumber,
    close() {
      if (held.get(place.real) !== entry) return;
      held.delete(place.real);
      release(entry);
    },
  };
}
