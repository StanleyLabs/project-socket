import { fork, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createBrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import {
  ACTION_LOG_SCHEMA_VERSION,
  ActionLogError,
  openActionLog,
  type ActionLog,
  type LogEntry,
  type NewLogEntry,
} from '../src/log/action-log.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

const dataFolderSrc = fileURLToPath(new URL('../src/data-folder.ts', import.meta.url));
const actionLogSrc = fileURLToPath(new URL('../src/log/action-log.ts', import.meta.url));
const clockSrc = fileURLToPath(new URL('../src/clock.ts', import.meta.url));

const OUTCOMES = ['succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown'] as const;

let root: string;
let dir: string;
let folders: DataFolder[];
let logs: ActionLog[];
let children: { child: ChildProcess; exited: Promise<void> }[];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const file = (name: string, target = dir) => path.join(target, name);

function snapshot(target = dir): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of readdirSync(target).sort()) {
    const full = path.join(target, name);
    const stat = statSync(full, { bigint: true });
    const content = stat.isDirectory() ? JSON.stringify(snapshot(full)) : readFileSync(full).toString('base64');
    result[name] = `${stat.mtimeNs}:${content}`;
  }
  return result;
}

function openFolder(target = dir): DataFolder {
  const folder = openDataFolder(target);
  folders.push(folder);
  return folder;
}

function openLog(folder = openFolder(), clock = createBrainClock()): ActionLog {
  const log = openActionLog(folder, clock);
  logs.push(log);
  return log;
}

function closeAll(): void {
  for (const log of logs) log.close();
  logs = [];
  for (const folder of folders) folder.close();
  folders = [];
}

function refusal(folder: DataFolder): ActionLogError {
  try {
    openLog(folder);
  } catch (error) {
    if (error instanceof ActionLogError) return error;
    throw error;
  }
  throw new Error('The action log opened, but a refusal was expected');
}

function sent(actionId: string, extra: Partial<NewLogEntry> = {}): NewLogEntry {
  return {
    kind: 'sent',
    actionId,
    bodyId: 'sim-1',
    runId: 'run-1',
    capability: 'sim.echo',
    args: { text: 'hello' },
    ...extra,
  };
}

function outcome(actionId: string, kind: (typeof OUTCOMES)[number], extra: Partial<NewLogEntry> = {}): NewLogEntry {
  return { kind, actionId, bodyId: 'sim-1', runId: 'run-1', ...extra };
}

function spawnChild(script: string, args: string[] = []): {
  child: ChildProcess;
  exited: Promise<number | null>;
  next: () => Promise<unknown>;
} {
  const child = fork(script, args, { execArgv: ['--experimental-strip-types'] });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  children.push({ child, exited: exited.then(() => undefined) });
  const next = () =>
    new Promise<unknown>((resolve, reject) => {
      const done = () => {
        child.off('exit', onExit);
        child.off('error', onError);
        child.off('message', onMessage);
      };
      const onExit = (code: number | null) => {
        done();
        reject(new Error(`Child exited early with code ${code}`));
      };
      const onError = (error: Error) => {
        done();
        reject(error);
      };
      const onMessage = (message: unknown) => {
        done();
        resolve(message);
      };
      child.on('exit', onExit);
      child.on('error', onError);
      child.on('message', onMessage);
    });
  return { child, exited, next };
}

function writeTemp(name: string, contents: string): string {
  const target = path.join(root, name);
  writeFileSync(target, contents);
  return target;
}

function mutationScript(): string {
  return writeTemp(
    'mutate-log.mjs',
    `import { DatabaseSync } from 'node:sqlite';
const file = process.argv[2];
const sql = process.argv[3];
const db = new DatabaseSync(file);
try {
  db.exec(sql);
  process.send({ ok: true, rows: db.prepare('SELECT seq, kind, action_id FROM entries ORDER BY seq').all() });
} catch (error) {
  process.send({ ok: false, message: String(error.message), recursive: db.prepare('PRAGMA recursive_triggers').get() });
} finally {
  db.close();
}
`,
  );
}

async function mutate(sql: string): Promise<{ ok: boolean; message?: string; recursive?: unknown; rows?: unknown }> {
  const child = spawnChild(mutationScript(), [file('actions.db'), sql]);
  const result = (await child.next()) as { ok: boolean; message?: string; recursive?: unknown; rows?: unknown };
  await child.exited;
  return result;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'action-log-')));
  dir = path.join(root, 'data');
  mkdirSync(dir);
  folders = [];
  logs = [];
  children = [];
});

afterEach(async () => {
  closeAll();
  await Promise.all(
    children.map(async ({ child, exited }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }),
  );
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('opening', () => {
  it('creates actions.db beside the held data folder and leaves lock.db and brain.db alone', () => {
    const folder = openFolder();
    const beforeLock = readFileSync(file('lock.db'));
    const beforeBrain = readFileSync(file('brain.db'));
    const log = openLog(folder);
    expect(existsSync(file('actions.db'))).toBe(true);
    expect(log.entries()).toEqual([]);
    log.close();
    expect(readFileSync(file('lock.db')).equals(beforeLock)).toBe(true);
    expect(readFileSync(file('brain.db')).equals(beforeBrain)).toBe(true);
  });

  it('stores schema version 1', () => {
    expect(ACTION_LOG_SCHEMA_VERSION).toBe(1);
    openLog();
  });

  it('refuses an unknown schema version and changes nothing', async () => {
    const folder = openFolder();
    folder.close();
    folders = [];
    const script = writeTemp(
      'wrong-schema.mjs',
      `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec(\`
  CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
  INSERT INTO meta(key, value) VALUES ('schema_version', '99');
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
\`);
db.close();
`,
    );
    const child = spawnChild(script, [file('actions.db')]);
    await child.exited;
    const held = openFolder();
    const before = snapshot();
    const error = refusal(held);
    expect(error.code).toBe('unknown_schema');
    expect(error.message).toMatch(/schema/i);
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ['text', () => writeFileSync(file('actions.db'), 'this is not a database '.repeat(40))],
    ['zeros', () => writeFileSync(file('actions.db'), Buffer.alloc(4096))],
    ['an empty file', () => writeFileSync(file('actions.db'), Buffer.alloc(0))],
  ])('refuses a damaged actions.db (%s) and changes nothing when there was nothing to recover', (_name, prepare) => {
    const folder = openFolder();
    prepare();
    const before = snapshot();
    const error = refusal(folder);
    expect(error.code).toBe('damaged');
    expect(error.message).toMatch(/actions\.db/);
    expect(snapshot()).toEqual(before);
  });
});

describe('appendMany', () => {
  it('saves a batch in order and returns the saved entries in that order', () => {
    const log = openLog();
    const saved = log.appendMany([
      sent('act-1'),
      outcome('act-1', 'succeeded', { detail: 'ok' }),
      sent('act-2'),
    ]);
    expect(saved.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(saved.map((entry) => entry.kind)).toEqual(['sent', 'succeeded', 'sent']);
    expect(saved.map((entry) => entry.actionId)).toEqual(['act-1', 'act-1', 'act-2']);
    expect(log.entries()).toEqual(saved);
  });

  it('saves nothing when one entry is invalid, and the error says which entry', () => {
    const log = openLog();
    log.append(sent('keep-1'));
    const before = log.entries();
    let caught: unknown;
    try {
      log.appendMany([sent('act-1'), { kind: '' }, sent('act-2')]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionLogError);
    expect((caught as ActionLogError).code).toBe('invalid');
    expect((caught as ActionLogError).message).toMatch(/entry 1/);
    expect(log.entries()).toEqual(before);
  });

  it('saves nothing when a later entry in the batch is refused', () => {
    const log = openLog();
    log.append(sent('act-1'));
    const before = log.entries();
    let caught: unknown;
    try {
      log.appendMany([outcome('act-1', 'succeeded'), sent('act-1')]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionLogError);
    expect((caught as ActionLogError).code).toBe('invalid');
    expect((caught as ActionLogError).message).toMatch(/entry 1/);
    expect(log.entries()).toEqual(before);
  });

  it('keeps the same sync settings as append', () => {
    const log = openLog();
    const before = log.settings();
    log.appendMany([sent('act-1'), outcome('act-1', 'succeeded')]);
    expect(log.settings()).toEqual(before);
    expect(before).toMatchObject({
      synchronous: 3,
      fullfsync: 1,
      busyTimeout: 0,
      journalMode: 'delete',
    });
  });
});

describe('append and read', () => {
  it('stores brain time, wall time and a sequence number, and reads back in sequence order', () => {
    let wall = 1_700_000_000_000;
    let mono = 0;
    const clock = createBrainClock({ wallMs: () => wall, monoMs: () => mono });
    const log = openLog(openFolder(), clock);

    const first = log.append(sent('act-1'));
    wall = 1_000;
    mono = 25;
    const second = log.append(outcome('act-1', 'succeeded', { detail: 'ok' }));

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(first.brainTime).toBe(1_700_000_000_000);
    expect(second.brainTime).toBe(1_700_000_000_025);
    expect(first.wallTime).toBe(new Date(1_700_000_000_000).toISOString());
    expect(second.wallTime).toBe(new Date(1_000).toISOString());
    expect(log.entries().map((entry) => entry.seq)).toEqual([1, 2]);
    expect(log.entries()[0]).toMatchObject({
      kind: 'sent',
      actionId: 'act-1',
      capability: 'sim.echo',
      args: { text: 'hello' },
    });
  });

  it('survives closing and reopening', () => {
    const folder = openFolder();
    const log = openLog(folder);
    log.append(sent('act-1'));
    log.append(outcome('act-1', 'failed', { detail: 'nope' }));
    const written = log.entries();
    log.close();
    logs = [];

    const again = openLog(folder);
    expect(again.entries()).toEqual(written);
  });

  it('refuses a second sent or a second outcome for the same actionId', () => {
    const log = openLog();
    log.append(sent('act-1'));
    expect(() => log.append(sent('act-1'))).toThrow(ActionLogError);
    log.append(outcome('act-1', 'succeeded'));
    expect(() => log.append(outcome('act-1', 'failed'))).toThrow(ActionLogError);
    const late = log.append({ kind: 'late_result', actionId: 'act-1', detail: 'arrived later' });
    expect(late.kind).toBe('late_result');
    expect(log.entries().filter((entry) => entry.kind === 'succeeded')).toHaveLength(1);
  });

  it('allows refused, expired and stopped with no sent entry', () => {
    const log = openLog();
    log.append(outcome('refused-1', 'refused'));
    log.append(outcome('expired-1', 'expired'));
    log.append(outcome('stopped-1', 'stopped'));
    expect(log.entries().map((entry) => entry.kind)).toEqual(['refused', 'expired', 'stopped']);
  });

  it('refuses another process that tries to read the open log, and the next write still works', async () => {
    const folder = openFolder();
    const log = openLog(folder);
    log.append(sent('act-1'));

    const reader = spawnChild(
      writeTemp(
        'read-open-log.mjs',
        `import { DatabaseSync } from 'node:sqlite';
try {
  const db = new DatabaseSync(process.argv[2], { timeout: 0, readOnly: true });
  const rows = db.prepare('SELECT count(*) AS n FROM entries').get();
  db.close();
  process.send({ ok: true, rows });
} catch (error) {
  process.send({ ok: false, message: String(error.message) });
}
`,
      ),
      [file('actions.db')],
    );
    const result = (await reader.next()) as { ok: boolean; message?: string };
    await reader.exited;
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/locked|busy/i);

    const written = log.append(outcome('act-1', 'succeeded'));
    expect(written.kind).toBe('succeeded');
    expect(log.entries().map((entry) => entry.kind)).toEqual(['sent', 'succeeded']);
  });

  it.skipIf(process.platform === 'win32')(
    'throws a clear error when a write fails under a file size limit, then writes after the limit is gone',
    async () => {
      const folder = openFolder();
      const log = openLog(folder);
      log.append(sent('act-1'));
      log.append(outcome('act-1', 'succeeded'));
      const before = log.entries();
      log.close();
      logs = [];
      folder.close();
      folders = [];

      const worker = writeTemp(
        'limited-write.mjs',
        `import { openDataFolder } from ${JSON.stringify(pathToFileURL(dataFolderSrc).href)};
import { createBrainClock } from ${JSON.stringify(pathToFileURL(clockSrc).href)};
import { openActionLog, ActionLogError } from ${JSON.stringify(pathToFileURL(actionLogSrc).href)};
try { process.on('SIGXFSZ', () => undefined); } catch {}
const folder = openDataFolder(process.argv[2]);
const log = openActionLog(folder, createBrainClock());
try {
  log.append({ kind: 'late_result', actionId: 'act-1', args: { blob: 'x'.repeat(1_000_000) } });
  console.log('REPORT ' + JSON.stringify({ kind: 'wrote', count: log.entries().length }));
} catch (error) {
  console.log('REPORT ' + JSON.stringify({
    kind: 'failed',
    code: error instanceof ActionLogError ? error.code : undefined,
    message: String(error instanceof Error ? error.message : error),
    count: log.entries().length,
  }));
} finally {
  log.close();
  folder.close();
}
`,
      );
      const limitBlocks = Math.ceil(statSync(file('actions.db')).size / 512) + 4;
      const child = spawn('bash', [
        '-c',
        `ulimit -S -f ${limitBlocks}; exec node --experimental-strip-types ${JSON.stringify(worker)} ${JSON.stringify(dir)}`,
      ]);
      children.push({ child, exited: new Promise((resolve) => child.once('exit', () => resolve())) });
      const output = await new Promise<string>((resolve, reject) => {
        let text = '';
        let err = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          text += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          err += chunk.toString();
        });
        child.once('error', reject);
        child.once('exit', (code) => {
          if (!text.includes('REPORT ')) reject(new Error(`limited write child exited ${code}: ${err || text}`));
          else resolve(text);
        });
      });
      const reportLine = output.split(/\r?\n/).find((line) => line.startsWith('REPORT '));
      const report = z
        .object({ kind: z.enum(['wrote', 'failed']), code: z.string().optional(), message: z.string().optional(), count: z.number() })
        .parse(JSON.parse((reportLine ?? '').slice('REPORT '.length)));
      expect(report.kind).toBe('failed');
      expect(report.code).toBe('write_failed');
      expect(report.message).toMatch(/action log/i);
      expect(report.count).toBe(before.length);

      const again = openLog(openFolder());
      expect(again.entries()).toEqual(before);
      again.append(sent('act-2'));
      expect(again.entries().map((entry) => entry.kind)).toEqual(['sent', 'succeeded', 'sent']);
    },
  );
});

describe('append-only rules', () => {
  it('refuses changing, deleting and replacing from a plain connection with default settings', async () => {
    const folder = openFolder();
    const log = openLog(folder);
    log.append(sent('act-1'));
    log.append(outcome('act-1', 'succeeded'));
    const written = log.entries();
    log.close();
    logs = [];
    folder.close();
    folders = [];

    const update = await mutate("UPDATE entries SET kind = 'failed' WHERE seq = 1");
    expect(update.ok).toBe(false);
    expect(update.message).toBeTruthy();

    const del = await mutate('DELETE FROM entries WHERE seq = 1');
    expect(del.ok).toBe(false);

    const replaceSeq = await mutate(
      "INSERT OR REPLACE INTO entries(seq, brain_time, wall_time, kind, action_id) VALUES (1, 1, 't', 'unknown', 'act-1')",
    );
    expect(replaceSeq.ok).toBe(false);
    expect(replaceSeq.recursive).toEqual({ recursive_triggers: 0 });

    const replaceSent = await mutate(
      "INSERT OR REPLACE INTO entries(seq, brain_time, wall_time, kind, action_id) VALUES (9, 1, 't', 'sent', 'act-1')",
    );
    expect(replaceSent.ok).toBe(false);

    const replaceOutcome = await mutate(
      "INSERT OR REPLACE INTO entries(seq, brain_time, wall_time, kind, action_id) VALUES (10, 1, 't', 'failed', 'act-1')",
    );
    expect(replaceOutcome.ok).toBe(false);

    const again = openLog();
    expect(again.entries()).toEqual(written);
  });
});

describe('restart recovery', () => {
  it('marks every sent action with no outcome as unknown, once', () => {
    const folder = openFolder();
    const log = openLog(folder);
    log.append(sent('open-1'));
    log.append(sent('done-1'));
    log.append(outcome('done-1', 'succeeded'));
    log.append(outcome('refused-1', 'refused'));
    log.append(sent('open-2'));
    log.close();
    logs = [];

    const again = openLog(folder);
    const kinds = again.entries().map((entry) => [entry.actionId, entry.kind]);
    expect(kinds).toEqual([
      ['open-1', 'sent'],
      ['done-1', 'sent'],
      ['done-1', 'succeeded'],
      ['refused-1', 'refused'],
      ['open-2', 'sent'],
      ['open-1', 'unknown'],
      ['open-2', 'unknown'],
    ]);
    again.close();
    logs = [];

    const third = openLog(folder);
    expect(third.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(2);
  });

  it.each(['actions.db-journal', 'actions.db-wal', 'actions.db-shm'])(
    'recovers leftover %s instead of refusing them',
    async (leftover) => {
      const folder = openFolder();
      const log = openLog(folder);
      log.append(sent('act-1'));
      log.append(outcome('act-1', 'succeeded'));
      const written = log.entries();
      log.close();
      logs = [];
      folder.close();
      folders = [];

      const beforeCrash = readFileSync(file('actions.db'));

      if (leftover === 'actions.db-journal') {
        const script = writeTemp(
          'leave-journal.mjs',
          `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { timeout: 0 });
db.exec('PRAGMA journal_mode = DELETE');
db.exec('PRAGMA cache_size = 1');
db.exec('BEGIN EXCLUSIVE');
const insert = db.prepare("INSERT INTO entries(brain_time, wall_time, kind, action_id, detail) VALUES (1, 't', 'late_result', 'act-1', ?)");
const blob = 'x'.repeat(8000);
for (let i = 0; i < 80; i++) insert.run(blob);
process.send({ ready: true });
setInterval(() => {}, 1000);
`,
        );
        const child = spawnChild(script, [file('actions.db')]);
        expect(await child.next()).toEqual({ ready: true });
        child.child.kill('SIGKILL');
        await child.exited;
      } else {
        const script = writeTemp(
          'leave-wal.mjs',
          `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { timeout: 0 });
db.exec('PRAGMA journal_mode = WAL');
db.exec("INSERT INTO entries(brain_time, wall_time, kind, action_id) VALUES (1, 't', 'late_result', 'act-1')");
process.send({
  ready: true,
  wal: true,
});
setInterval(() => {}, 1000);
`,
        );
        const child = spawnChild(script, [file('actions.db')]);
        expect(await child.next()).toMatchObject({ ready: true });
        child.child.kill('SIGKILL');
        await child.exited;
      }

      expect(existsSync(file(leftover))).toBe(true);
      if (leftover === 'actions.db-journal') {
        expect(readFileSync(file('actions.db')).equals(beforeCrash)).toBe(false);
      }

      const held = openFolder();
      const again = openLog(held);
      const entries = again.entries();
      expect(entries.slice(0, written.length)).toEqual(written);
      expect(entries.some((entry) => entry.kind === 'succeeded')).toBe(true);
      if (leftover === 'actions.db-journal') {
        expect(entries.some((entry) => entry.kind === 'late_result')).toBe(false);
      }
    },
  );
});

describe('locking and settings', () => {
  it('fails at once when another process has locked the log', async () => {
    const folder = openFolder();
    openLog(folder).close();
    logs = [];

    const script = writeTemp(
      'hold-log.mjs',
      `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { timeout: 0 });
db.exec('PRAGMA locking_mode = EXCLUSIVE');
db.exec('BEGIN EXCLUSIVE');
db.exec('COMMIT');
process.send({ locked: true });
setInterval(() => {}, 1000);
`,
    );
    const holder = spawnChild(script, [file('actions.db')]);
    expect(await holder.next()).toEqual({ locked: true });

    const start = performance.now();
    const error = refusal(folder);
    const elapsedMs = performance.now() - start;
    expect(error.code).toBe('locked');
    expect(error.message.length).toBeGreaterThan(10);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('turns on the safest sync settings', () => {
    const log = openLog();
    expect(log.settings()).toMatchObject({
      synchronous: 3,
      fullfsync: 1,
      busyTimeout: 0,
      journalMode: 'delete',
    });
  });
});

describe('crash safety', () => {
  it('never leaves part of an appendMany batch after 20 force-quits', async () => {
    const writer = writeTemp(
      'batch-writer.mjs',
      `import { openDataFolder } from ${JSON.stringify(pathToFileURL(dataFolderSrc).href)};
import { createBrainClock } from ${JSON.stringify(pathToFileURL(clockSrc).href)};
import { openActionLog } from ${JSON.stringify(pathToFileURL(actionLogSrc).href)};

const dir = process.argv[2];
const folder = openDataFolder(dir);
const log = openActionLog(folder, createBrainClock());
process.send({ kind: 'ready' });

let n = 0;
const timer = setInterval(() => {
  n += 1;
  const batch = [];
  for (let i = 0; i < 5; i++) {
    batch.push({ kind: 'refused', actionId: 'b' + n + '-' + i, bodyId: 'sim-1', runId: 'run-1' });
  }
  log.appendMany(batch);
  process.send({ kind: 'confirmed', batch: n });
}, 5);

process.on('disconnect', () => {
  clearInterval(timer);
  log.close();
  folder.close();
  process.exit(0);
});
`,
    );

    const crashes = repeatCount(20, 2);
    for (let i = 0; i < crashes; i++) {
      const target = path.join(root, `batch-crash-${i}`);
      mkdirSync(target);
      const child = spawnChild(writer, [target]);
      expect(await child.next()).toEqual({ kind: 'ready' });

      const confirmed = new Set<number>();
      const collect = (message: unknown) => {
        const parsed = z.object({ kind: z.literal('confirmed'), batch: z.number() }).safeParse(message);
        if (parsed.success) confirmed.add(parsed.data.batch);
      };
      child.child.on('message', collect);
      const waitUntil = Date.now() + 2_000;
      while (confirmed.size === 0 && Date.now() < waitUntil) await sleep(5);
      expect(confirmed.size, `crash ${i} never confirmed a batch`).toBeGreaterThan(0);
      await sleep(Math.random() * 40);
      child.child.kill('SIGKILL');
      await child.exited;
      child.child.off('message', collect);

      const folder = openFolder(target);
      const log = openLog(folder);
      const ids = new Set(log.entries().map((entry) => entry.actionId).filter((id): id is string => id !== null));
      const batches = new Set<number>();
      for (const id of ids) {
        const match = /^b(\d+)-(\d+)$/.exec(id);
        if (match) batches.add(Number(match[1]));
      }
      for (const batch of batches) {
        for (let part = 0; part < 5; part++) {
          expect(ids.has(`b${batch}-${part}`), `crash ${i} left a partial batch ${batch}`).toBe(true);
        }
      }
      for (const batch of confirmed) {
        for (let part = 0; part < 5; part++) {
          expect(ids.has(`b${batch}-${part}`), `crash ${i} lost confirmed batch ${batch}`).toBe(true);
        }
      }
      log.close();
      logs = [];
      folder.close();
      folders = [];
    }
  }, 90_000);

  it('keeps every confirmed write after 50 force-quits, and marks unfinished actions unknown once', async () => {
    const writer = writeTemp(
      'writer.mjs',
      `import { openDataFolder } from ${JSON.stringify(pathToFileURL(dataFolderSrc).href)};
import { createBrainClock } from ${JSON.stringify(pathToFileURL(clockSrc).href)};
import { openActionLog } from ${JSON.stringify(pathToFileURL(actionLogSrc).href)};

const dir = process.argv[2];
const folder = openDataFolder(dir);
const log = openActionLog(folder, createBrainClock());
process.send({ kind: 'ready' });

let n = 0;
const timer = setInterval(() => {
  n += 1;
  const actionId = 'act-' + n;
  const sent = log.append({
    kind: 'sent',
    actionId,
    bodyId: 'sim-1',
    runId: 'run-1',
    capability: 'sim.echo',
    args: { n },
  });
  process.send({ kind: 'confirmed', seq: sent.seq, actionId, entry: 'sent' });
  if (n % 2 === 0) {
    const done = log.append({ kind: 'succeeded', actionId, bodyId: 'sim-1', runId: 'run-1' });
    process.send({ kind: 'confirmed', seq: done.seq, actionId, entry: 'succeeded' });
  }
}, 5);

process.on('disconnect', () => {
  clearInterval(timer);
  log.close();
  folder.close();
  process.exit(0);
});
`,
    );

    const crashes = repeatCount(50, 3);
    for (let i = 0; i < crashes; i++) {
      const target = path.join(root, `crash-${i}`);
      mkdirSync(target);
      const child = spawnChild(writer, [target]);
      expect(await child.next()).toEqual({ kind: 'ready' });

      const confirmed: { seq: number; actionId: string; entry: string }[] = [];
      const collect = (message: unknown) => {
        const parsed = z
          .object({ kind: z.literal('confirmed'), seq: z.number(), actionId: z.string(), entry: z.string() })
          .safeParse(message);
        if (parsed.success) confirmed.push(parsed.data);
      };
      child.child.on('message', collect);
      await sleep(Math.random() * 40);
      child.child.kill('SIGKILL');
      await child.exited;
      child.child.off('message', collect);

      const folder = openFolder(target);
      const log = openLog(folder);
      const entries = log.entries();
      for (const item of confirmed) {
        expect(entries.some((entry) => entry.seq === item.seq && entry.actionId === item.actionId && entry.kind === item.entry)).toBe(
          true,
        );
      }

      const sentIds = new Set(entries.filter((entry) => entry.kind === 'sent').map((entry) => entry.actionId));
      const outcomeIds = new Set(
        entries.filter((entry) => OUTCOMES.includes(entry.kind as (typeof OUTCOMES)[number])).map((entry) => entry.actionId),
      );
      for (const actionId of sentIds) {
        if (actionId && !outcomeIds.has(actionId)) {
          throw new Error(`Crash ${i} left ${actionId} without an outcome`);
        }
      }
      const unknowns = entries.filter((entry) => entry.kind === 'unknown');
      const unknownIds = unknowns.map((entry) => entry.actionId);
      expect(new Set(unknownIds).size).toBe(unknownIds.length);

      log.close();
      logs = [];
      const again = openLog(folder);
      expect(again.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(unknowns.length);
      again.close();
      logs = [];
      folder.close();
      folders = [];
    }
  }, 180_000);

  it('opens normally after 100 force-quits during the first start of the log', async () => {
    const starter = writeTemp(
      'first-start.mjs',
      `import { openDataFolder } from ${JSON.stringify(pathToFileURL(dataFolderSrc).href)};
import { createBrainClock } from ${JSON.stringify(pathToFileURL(clockSrc).href)};
import { openActionLog } from ${JSON.stringify(pathToFileURL(actionLogSrc).href)};
const folder = openDataFolder(process.argv[2]);
process.send({ kind: 'ready' });
const log = openActionLog(folder, createBrainClock());
process.send({ kind: 'opened' });
setInterval(() => {}, 1000);
`,
    );

    const crashes = repeatCount(100, 3);
    for (let i = 0; i < crashes; i++) {
      const target = path.join(root, `first-${i}`);
      mkdirSync(target);
      const child = spawnChild(starter, [target]);
      expect(await child.next()).toEqual({ kind: 'ready' });
      await sleep(Math.random() * 40);
      child.child.kill('SIGKILL');
      await child.exited;

      const folder = openFolder(target);
      const log = openLog(folder);
      expect(log.entries()).toEqual([]);
      log.close();
      logs = [];
      folder.close();
      folders = [];
    }
  }, 180_000);

  it('finishes unknown recovery after a crash while those entries were being added', async () => {
    const folder = openFolder();
    const log = openLog(folder);
    for (let i = 0; i < 40; i++) log.append(sent(`open-${i}`));
    log.close();
    logs = [];
    folder.close();
    folders = [];

    const opener = writeTemp(
      'recover.mjs',
      `import { openDataFolder } from ${JSON.stringify(pathToFileURL(dataFolderSrc).href)};
import { createBrainClock } from ${JSON.stringify(pathToFileURL(clockSrc).href)};
import { openActionLog } from ${JSON.stringify(pathToFileURL(actionLogSrc).href)};
const folder = openDataFolder(process.argv[2]);
process.send({ kind: 'locked' });
const log = openActionLog(folder, createBrainClock());
process.send({ kind: 'opened', count: log.entries().length });
setInterval(() => {}, 1000);
`,
    );

    const crashes = repeatCount(8, 2);
    for (let i = 0; i < crashes; i++) {
      const child = spawnChild(opener, [dir]);
      expect(await child.next()).toEqual({ kind: 'locked' });
      await sleep(Math.random() * 30);
      child.child.kill('SIGKILL');
      await child.exited;
    }

    const held = openFolder();
    const again = openLog(held);
    const unknowns = again.entries().filter((entry) => entry.kind === 'unknown');
    expect(unknowns).toHaveLength(40);
    expect(new Set(unknowns.map((entry) => entry.actionId)).size).toBe(40);
    again.close();
    logs = [];
    const third = openLog(held);
    expect(third.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(40);
  }, 60_000);
});

describe.skipIf(process.env['ACTION_LOG_TIMING'] !== '1')('timing', () => {
  it('reports the median and slowest of 1000 durable writes', () => {
    const log = openLog();
    const times: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      log.append(outcome(`timed-${i}`, 'refused'));
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const median = times[500] ?? 0;
    const slowest = times[999] ?? 0;
    console.log(`action log write ms: median=${median.toFixed(3)} slowest=${slowest.toFixed(3)}`);
    expect(median).toBeGreaterThan(0);
    expect(slowest).toBeGreaterThanOrEqual(median);
  }, 120_000);

  it('reports how long opening takes with 100,000 entries', async () => {
    const folder = openFolder();
    const log = openLog(folder);
    log.close();
    logs = [];

    const filler = spawnChild(
      writeTemp(
        'fill-log.mjs',
        `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { timeout: 0 });
const insert = db.prepare(
  'INSERT INTO entries(seq, brain_time, wall_time, kind, action_id, body_id, run_id, capability, args, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
);
db.exec('BEGIN');
for (let i = 0; i < 50_000; i++) {
  const actionId = 'bulk-' + i;
  const seq = i * 2 + 1;
  insert.run(seq, 1, 't', 'sent', actionId, 'sim-1', 'run-1', 'sim.echo', '{}', null);
  insert.run(seq + 1, 1, 't', 'succeeded', actionId, 'sim-1', 'run-1', null, null, null);
}
db.exec('COMMIT');
db.close();
process.send({ filled: 100_000 });
`,
      ),
      [file('actions.db')],
    );
    expect(await filler.next()).toEqual({ filled: 100_000 });
    await filler.exited;

    const start = performance.now();
    const again = openLog(folder);
    const elapsedMs = performance.now() - start;
    console.log(`action log open with 100000 entries ms: ${elapsedMs.toFixed(3)}`);
    expect(again.entries()).toHaveLength(100_000);
    expect(elapsedMs).toBeGreaterThan(0);
  }, 120_000);
});

// Keep TypeScript from treating LogEntry as unused if a matcher needs the type later.
export type { LogEntry };
