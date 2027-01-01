// Append-only action log at DATA_DIR/actions.db.
//
// Open it only while this process holds the data folder lock. Close the log
// before closing the data folder. Never open lock.db or brain.db from here.
// While this log is open, nothing else in the brain may open actions.db.
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { BrainClock } from '../clock.ts';
import type { DataFolder } from '../data-folder.ts';

export const ACTION_LOG_SCHEMA_VERSION = 1;

const LOG = 'actions.db';
const NEW = 'actions.db-new';
const SIDE_FILES = ['-journal', '-wal', '-shm'].map((suffix) => LOG + suffix);
const NEW_SIDE_FILES = ['-journal', '-wal', '-shm'].map((suffix) => NEW + suffix);
const OUTCOMES = new Set(['succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown']);

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const SQLITE_CONSTRAINT = 19;

const id = z.string().min(1).max(128);
const newEntrySchema = z.strictObject({
  kind: z.string().min(1).max(64),
  actionId: id.optional(),
  bodyId: id.optional(),
  runId: id.optional(),
  capability: z.string().min(1).max(64).optional(),
  args: z.unknown().optional(),
  detail: z.string().max(500).optional(),
});

export type NewLogEntry = z.infer<typeof newEntrySchema>;

export type LogEntry = {
  seq: number;
  brainTime: number;
  wallTime: string;
  kind: string;
  actionId: string | null;
  bodyId: string | null;
  runId: string | null;
  capability: string | null;
  args: unknown;
  detail: string | null;
};

export type LogSettings = {
  synchronous: number;
  fullfsync: number;
  checkpointFullfsync: number;
  busyTimeout: number;
  journalMode: string;
  recursiveTriggers: number;
};

export type ActionLogErrorCode = 'locked' | 'damaged' | 'unknown_schema' | 'write_failed' | 'closed' | 'invalid';

export class ActionLogError extends Error {
  readonly code: ActionLogErrorCode;
  readonly index?: number;

  constructor(code: ActionLogErrorCode, message: string, options?: ErrorOptions & { index?: number }) {
    super(message, options);
    this.name = 'ActionLogError';
    this.code = code;
    if (options?.index !== undefined) this.index = options.index;
  }
}

export type ActionLog = {
  readonly path: string;
  append(entry: NewLogEntry): LogEntry;
  appendMany(entries: NewLogEntry[]): LogEntry[];
  entries(): LogEntry[];
  settings(): LogSettings;
  close(): void;
};

const openLogs = new Set<string>();

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

function sqliteCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' ? code & 0xff : undefined;
}

const isBusy = (error: unknown) => sqliteCode(error) === SQLITE_BUSY || sqliteCode(error) === SQLITE_LOCKED;
const isCorrupt = (error: unknown) => sqliteCode(error) === SQLITE_CORRUPT || sqliteCode(error) === SQLITE_NOTADB;

function locked(file: string, cause?: unknown): ActionLogError {
  return new ActionLogError('locked', `The action log "${file}" is locked. Another process is using it.`, { cause });
}

function damaged(file: string, why: string, cause?: unknown): ActionLogError {
  return new ActionLogError(
    'damaged',
    `The action log "${file}" is damaged or unusable: ${why}. Restore it from a backup.`,
    { cause },
  );
}

function unknownSchema(file: string, version: string): ActionLogError {
  return new ActionLogError(
    'unknown_schema',
    `The action log "${file}" has schema version ${version}, which this brain does not know.`,
  );
}

function writeFailed(file: string, cause: unknown): ActionLogError {
  return new ActionLogError('write_failed', `Could not write to the action log "${file}": ${describe(cause)}.`, {
    cause,
  });
}

function pragmaNumber(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get();
  const value = row?.[name] ?? row?.['timeout'] ?? Object.values(row ?? {})[0];
  return typeof value === 'bigint' ? Number(value) : Number(value);
}

function pragmaText(db: DatabaseSync, name: string): string {
  const row = db.prepare(`PRAGMA ${name}`).get();
  const value = row?.[name] ?? Object.values(row ?? {})[0];
  return String(value);
}

function applySafety(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout = 0');
  db.exec('PRAGMA locking_mode = EXCLUSIVE');
  db.exec('BEGIN EXCLUSIVE');
  db.exec('COMMIT');
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec('PRAGMA synchronous = EXTRA');
  db.exec('PRAGMA fullfsync = ON');
  db.exec('PRAGMA checkpoint_fullfsync = ON');
  db.exec('PRAGMA foreign_keys = ON');
}

function syncFile(file: string): void {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncFolder(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeFirstStartLeftovers(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const lower = name.toLowerCase();
    if (lower !== NEW && !NEW_SIDE_FILES.includes(lower)) continue;
    const target = path.join(dir, name);
    if (!statSync(target).isFile()) {
      throw new ActionLogError('damaged', `The leftover first-start file "${target}" is not an ordinary file.`);
    }
    rmSync(target);
  }
}

/** Builds a complete log under a temporary name, then renames it into place. */
function createNewLog(dir: string): void {
  removeFirstStartLeftovers(dir);
  const temporary = path.join(dir, NEW);
  const db = new DatabaseSync(temporary, { timeout: 0 });
  try {
    applySafety(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      createSchema(db);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The failed create is already being reported.
      }
      throw error;
    }
  } finally {
    db.close();
  }
  syncFile(temporary);
  renameSync(temporary, path.join(dir, LOG));
  syncFolder(dir);
}

function leftoversBeside(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => SIDE_FILES.includes(name.toLowerCase()));
}

function createSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE entries (
      seq INTEGER PRIMARY KEY NOT NULL,
      brain_time INTEGER NOT NULL,
      wall_time TEXT NOT NULL,
      kind TEXT NOT NULL,
      action_id TEXT,
      body_id TEXT,
      run_id TEXT,
      capability TEXT,
      args TEXT,
      detail TEXT
    ) STRICT;
    CREATE TABLE used_seq (
      seq INTEGER PRIMARY KEY NOT NULL
    ) STRICT;
    CREATE TABLE sent_actions (
      action_id TEXT PRIMARY KEY NOT NULL
    ) STRICT;
    CREATE TABLE finished_actions (
      action_id TEXT PRIMARY KEY NOT NULL
    ) STRICT;

    CREATE TRIGGER meta_no_update BEFORE UPDATE ON meta BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be changed');
    END;
    CREATE TRIGGER meta_no_delete BEFORE DELETE ON meta BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be deleted');
    END;
    CREATE TRIGGER entries_no_update BEFORE UPDATE ON entries BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be changed');
    END;
    CREATE TRIGGER entries_no_delete BEFORE DELETE ON entries BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be deleted');
    END;
    CREATE TRIGGER used_seq_no_update BEFORE UPDATE ON used_seq BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be changed');
    END;
    CREATE TRIGGER used_seq_no_delete BEFORE DELETE ON used_seq BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be deleted');
    END;
    CREATE TRIGGER sent_actions_no_update BEFORE UPDATE ON sent_actions BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be changed');
    END;
    CREATE TRIGGER sent_actions_no_delete BEFORE DELETE ON sent_actions BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be deleted');
    END;
    CREATE TRIGGER finished_actions_no_update BEFORE UPDATE ON finished_actions BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be changed');
    END;
    CREATE TRIGGER finished_actions_no_delete BEFORE DELETE ON finished_actions BEGIN
      SELECT RAISE(ABORT, 'the action log cannot be deleted');
    END;

    CREATE TRIGGER entries_before_insert BEFORE INSERT ON entries BEGIN
      SELECT RAISE(ABORT, 'sequence number already exists')
        WHERE EXISTS (SELECT 1 FROM used_seq WHERE seq = NEW.seq);
      SELECT RAISE(ABORT, 'sent already exists')
        WHERE NEW.kind = 'sent' AND NEW.action_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM sent_actions WHERE action_id = NEW.action_id);
      SELECT RAISE(ABORT, 'outcome already exists')
        WHERE NEW.kind IN ('succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown')
          AND NEW.action_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM finished_actions WHERE action_id = NEW.action_id);
    END;
    CREATE TRIGGER entries_after_insert AFTER INSERT ON entries BEGIN
      INSERT INTO used_seq(seq) VALUES (NEW.seq);
      INSERT INTO sent_actions(action_id)
        SELECT NEW.action_id WHERE NEW.kind = 'sent' AND NEW.action_id IS NOT NULL;
      INSERT INTO finished_actions(action_id)
        SELECT NEW.action_id
          WHERE NEW.kind IN ('succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown')
            AND NEW.action_id IS NOT NULL;
    END;

    INSERT INTO meta(key, value) VALUES ('schema_version', '${ACTION_LOG_SCHEMA_VERSION}');
  `);
}

function readSchemaVersion(db: DatabaseSync, file: string): number {
  const table = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'meta'").get();
  if (table?.['type'] !== 'table') throw damaged(file, 'the schema version is missing');
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const value = row?.['value'];
  if (typeof value !== 'string' || value.trim() === '') throw damaged(file, 'the schema version is missing');
  if (value !== String(ACTION_LOG_SCHEMA_VERSION)) throw unknownSchema(file, value);
  return ACTION_LOG_SCHEMA_VERSION;
}

function checkIntegrity(db: DatabaseSync, file: string): void {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0]?.['integrity_check'] !== 'ok') {
    throw damaged(file, 'it failed its integrity check');
  }
  const entries = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'entries'").get();
  if (entries?.['type'] !== 'table') throw damaged(file, 'the entries table is missing');
}

function inspectWithoutRecovery(file: string): void {
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    checkIntegrity(probe, file);
    readSchemaVersion(probe, file);
  } catch (error) {
    if (error instanceof ActionLogError) throw error;
    if (isBusy(error)) throw locked(file, error);
    throw damaged(file, describe(error), error);
  } finally {
    probe?.close();
  }
}

function textOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  throw new Error('The action log has a non-text field');
}

function rowToEntry(row: Record<string, unknown>): LogEntry {
  const argsText = row['args'];
  const wallTime = row['wall_time'];
  const kind = row['kind'];
  if (typeof wallTime !== 'string' || typeof kind !== 'string') {
    throw new Error('The action log has a damaged entry');
  }
  return {
    seq: Number(row['seq']),
    brainTime: Number(row['brain_time']),
    wallTime,
    kind,
    actionId: textOrNull(row['action_id']),
    bodyId: textOrNull(row['body_id']),
    runId: textOrNull(row['run_id']),
    capability: textOrNull(row['capability']),
    args: typeof argsText === 'string' ? (JSON.parse(argsText) as unknown) : null,
    detail: textOrNull(row['detail']),
  };
}

function unfinished(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT action_id AS actionId FROM entries WHERE kind = 'sent' AND action_id IS NOT NULL
       EXCEPT
       SELECT action_id FROM entries
         WHERE kind IN ('succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown')
           AND action_id IS NOT NULL`,
    )
    .all();
  return rows.map((row) => String(row['actionId']));
}

function nextSeq(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM entries').get();
  return Number(row?.['seq'] ?? 0) + 1;
}

function invalidEntry(message: string, index?: number, cause?: unknown): ActionLogError {
  return new ActionLogError('invalid', message, {
    ...(cause !== undefined ? { cause } : {}),
    ...(index !== undefined ? { index } : {}),
  });
}

function parseNewEntry(raw: unknown, index?: number): NewLogEntry {
  const which = index === undefined ? 'The action log entry' : `The action log entry ${index}`;
  const parsed = newEntrySchema.safeParse(raw);
  if (!parsed.success) {
    throw invalidEntry(`${which} is invalid: ${parsed.error.issues[0]?.message ?? 'bad entry'}.`, index);
  }
  const entry = parsed.data;
  if ((entry.kind === 'sent' || OUTCOMES.has(entry.kind)) && !entry.actionId) {
    throw invalidEntry(
      index === undefined ? `A ${entry.kind} entry needs an actionId.` : `${which} is invalid: a ${entry.kind} entry needs an actionId.`,
      index,
    );
  }
  return entry;
}

function refusedEntry(error: unknown, index?: number): ActionLogError {
  const which = index === undefined ? 'the entry' : `entry ${index}`;
  return invalidEntry(`The action log refused ${which}: ${describe(error)}.`, index, error);
}

function insertEntry(db: DatabaseSync, clock: BrainClock, entry: NewLogEntry): LogEntry {
  const seq = nextSeq(db);
  const brainTime = clock.now();
  const wallTime = new Date(clock.wallNow()).toISOString();
  const args = entry.args === undefined ? null : JSON.stringify(entry.args);
  db.prepare(
    `INSERT INTO entries(seq, brain_time, wall_time, kind, action_id, body_id, run_id, capability, args, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seq,
    brainTime,
    wallTime,
    entry.kind,
    entry.actionId ?? null,
    entry.bodyId ?? null,
    entry.runId ?? null,
    entry.capability ?? null,
    args,
    entry.detail ?? null,
  );
  return {
    seq,
    brainTime,
    wallTime,
    kind: entry.kind,
    actionId: entry.actionId ?? null,
    bodyId: entry.bodyId ?? null,
    runId: entry.runId ?? null,
    capability: entry.capability ?? null,
    args: entry.args === undefined ? null : entry.args,
    detail: entry.detail ?? null,
  };
}

function recoverUnknown(db: DatabaseSync, clock: BrainClock, file: string): void {
  for (const actionId of unfinished(db)) {
    try {
      db.exec('BEGIN IMMEDIATE');
      insertEntry(db, clock, { kind: 'unknown', actionId });
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The failed write is already being reported.
      }
      throw writeFailed(file, error);
    }
  }
}

function openDatabase(file: string): DatabaseSync {
  try {
    return new DatabaseSync(file, { timeout: 0 });
  } catch (error) {
    if (isBusy(error)) throw locked(file, error);
    if (isCorrupt(error)) throw damaged(file, describe(error), error);
    throw new ActionLogError('damaged', `Cannot open the action log "${file}": ${describe(error)}.`, { cause: error });
  }
}

/** Opens the action log. `folder` must stay open until this log is closed. */
export function openActionLog(folder: DataFolder, clock: BrainClock): ActionLog {
  const file = path.join(folder.path, LOG);
  if (openLogs.has(file)) throw locked(file);

  let existed = existsSync(file);
  let leftovers = leftoversBeside(folder.path);
  if (!existed && leftovers.length > 0) throw damaged(file, `leftover files ${leftovers.join(', ')} sit beside a missing log`);
  if (!existed) {
    try {
      createNewLog(folder.path);
    } catch (error) {
      if (error instanceof ActionLogError) throw error;
      if (isBusy(error)) throw locked(file, error);
      throw writeFailed(file, error);
    }
    existed = existsSync(file);
    leftovers = leftoversBeside(folder.path);
    if (!existed) throw damaged(file, 'the new log was not put in place');
  }
  if (existed && leftovers.length === 0) inspectWithoutRecovery(file);
  if (existed && !statSync(file).isFile()) throw damaged(file, 'it is not an ordinary file');

  const db = openDatabase(file);
  let closed = false;

  const ensureOpen = () => {
    if (closed) throw new ActionLogError('closed', `The action log "${file}" is closed.`);
  };

  try {
    applySafety(db);
    checkIntegrity(db, file);
    readSchemaVersion(db, file);
    recoverUnknown(db, clock, file);
  } catch (error) {
    db.close();
    if (error instanceof ActionLogError) throw error;
    if (isBusy(error)) throw locked(file, error);
    if (isCorrupt(error)) throw damaged(file, describe(error), error);
    throw writeFailed(file, error);
  }

  openLogs.add(file);

  const readAll = db.prepare(
    `SELECT seq, brain_time, wall_time, kind, action_id, body_id, run_id, capability, args, detail
     FROM entries ORDER BY seq`,
  );

  return {
    path: file,
    append(raw) {
      ensureOpen();
      const entry = parseNewEntry(raw);
      try {
        db.exec('BEGIN IMMEDIATE');
        const stored = insertEntry(db, clock, entry);
        db.exec('COMMIT');
        return stored;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Report the original failure.
        }
        if (error instanceof ActionLogError) throw error;
        if (sqliteCode(error) === SQLITE_CONSTRAINT || /already exists|cannot be/i.test(describe(error))) {
          throw refusedEntry(error);
        }
        throw writeFailed(file, error);
      }
    },
    appendMany(raws) {
      ensureOpen();
      if (!Array.isArray(raws)) {
        throw invalidEntry('The action log batch is invalid: expected a list of entries.');
      }
      const entries = raws.map((raw, index) => parseNewEntry(raw, index));
      if (entries.length === 0) return [];
      let failedAt: number | undefined;
      try {
        db.exec('BEGIN IMMEDIATE');
        const stored: LogEntry[] = [];
        for (let index = 0; index < entries.length; index += 1) {
          failedAt = index;
          stored.push(insertEntry(db, clock, entries[index]!));
        }
        db.exec('COMMIT');
        return stored;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Report the original failure.
        }
        if (error instanceof ActionLogError) throw error;
        if (sqliteCode(error) === SQLITE_CONSTRAINT || /already exists|cannot be/i.test(describe(error))) {
          throw refusedEntry(error, failedAt);
        }
        throw writeFailed(file, error);
      }
    },
    entries() {
      ensureOpen();
      return readAll.all().map((row) => rowToEntry(row));
    },
    settings() {
      ensureOpen();
      return {
        synchronous: pragmaNumber(db, 'synchronous'),
        fullfsync: pragmaNumber(db, 'fullfsync'),
        checkpointFullfsync: pragmaNumber(db, 'checkpoint_fullfsync'),
        busyTimeout: pragmaNumber(db, 'busy_timeout'),
        journalMode: pragmaText(db, 'journal_mode'),
        recursiveTriggers: pragmaNumber(db, 'recursive_triggers'),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      openLogs.delete(file);
      db.close();
    },
  };
}
