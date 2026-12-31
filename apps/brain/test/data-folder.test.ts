import { fork, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DataFolderError, openDataFolder, type DataFolder } from '../src/data-folder.ts';

// ---------------------------------------------------------------------------
// Separate processes
// ---------------------------------------------------------------------------

const helperScript = fileURLToPath(new URL('./data-folder-helper.ts', import.meta.url));

const outcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('opened'), brainNumber: z.number(), elapsedMs: z.number() }),
  z.object({ kind: z.literal('refused'), code: z.string(), message: z.string(), elapsedMs: z.number() }),
]);
type Outcome = z.infer<typeof outcomeSchema>;

type Brain = {
  child: ChildProcess;
  exited: Promise<void>;
  ask: (command: object) => Promise<unknown>;
  open: (dir: string, forget?: boolean) => Promise<Outcome>;
  close: () => Promise<void>;
  kill: () => Promise<void>;
};

let root: string;
let dir: string;
let brains: Brain[];
let opened: DataFolder[];

async function startBrain(): Promise<Brain> {
  const child = fork(helperScript, [], { execArgv: ['--expose-gc'] });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const next = () =>
    new Promise<unknown>((resolve, reject) => {
      const done = () => {
        child.off('exit', onExit);
        child.off('error', onError);
        child.off('message', onMessage);
      };
      const onExit = (code: number | null) => {
        done();
        reject(new Error(`Helper exited early with code ${code}`));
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
  const ask = (command: object) => {
    const reply = next();
    child.send(command);
    return reply;
  };
  const brain: Brain = {
    child,
    exited,
    ask,
    open: async (target, forget = false) => outcomeSchema.parse(await ask({ cmd: 'open', dir: target, forget })),
    close: async () => {
      expect(await ask({ cmd: 'close' })).toEqual({ kind: 'closed' });
    },
    kill: async () => {
      child.kill('SIGKILL');
      await exited;
    },
  };
  brains.push(brain);
  expect(await next()).toEqual({ kind: 'ready' });
  return brain;
}

function openHere(target = dir): DataFolder {
  const folder = openDataFolder(target);
  opened.push(folder);
  return folder;
}

function refusalHere(target = dir): DataFolderError {
  try {
    openHere(target);
  } catch (error) {
    if (error instanceof DataFolderError) return error;
    throw error;
  }
  throw new Error('The data folder opened, but a refusal was expected');
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const file = (name: string) => path.join(dir, name);
const names = (target = dir) => readdirSync(target).sort();

/** Every entry with its bytes and modification time. */
function snapshot(target = dir): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of names(target)) {
    const full = path.join(target, name);
    const stat = statSync(full, { bigint: true });
    const content = stat.isDirectory() ? JSON.stringify(snapshot(full)) : readFileSync(full).toString('base64');
    result[name] = `${stat.mtimeNs}:${content}`;
  }
  return result;
}

// ---------------------------------------------------------------------------
// SQLite fixtures. Tests may not import node:sqlite, so these few lines write
// a two-page database holding one table with one column.
// https://www.sqlite.org/fileformat2.html
// ---------------------------------------------------------------------------

const PAGE = 512;
type Field = { type: number; bytes: Buffer };

const integer = (value: number | bigint): Field => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(value));
  return { type: 6, bytes };
};
const real = (value: number): Field => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return { type: 7, bytes };
};
const text = (value: string): Field => {
  const bytes = Buffer.from(value);
  return { type: 13 + 2 * bytes.length, bytes };
};
const blob = (bytes: Buffer): Field => ({ type: 12 + 2 * bytes.length, bytes });

function cell(rowid: number, fields: Field[]): Buffer {
  const header = Buffer.from([fields.length + 1, ...fields.map((field) => field.type)]);
  const payload = Buffer.concat([header, ...fields.map((field) => field.bytes)]);
  // Lengths and types must fit in one byte, and payloads must be at least 4 bytes.
  if (payload.length < 4 || payload.length > 127 || fields.some((field) => field.type > 127)) {
    throw new Error('Fixture is outside what this writer supports');
  }
  return Buffer.concat([Buffer.from([payload.length, rowid]), payload]);
}

function fillPage(page: Buffer, start: number, cells: Buffer[]): void {
  page[start] = 0x0d; // table leaf
  page.writeUInt16BE(cells.length, start + 3);
  let end = PAGE;
  cells.forEach((content, i) => {
    end -= content.length;
    content.copy(page, end);
    page.writeUInt16BE(end, start + 8 + 2 * i);
  });
  page.writeUInt16BE(end, start + 5);
}

function database(rows: Field[], table = 'brain', column = 'brain_number'): Buffer {
  const first = Buffer.alloc(PAGE);
  const second = Buffer.alloc(PAGE);
  first.write('SQLite format 3\0', 'latin1');
  first.writeUInt16BE(PAGE, 16);
  first.set([1, 1, 0, 64, 32, 32], 18);
  first.writeUInt32BE(1, 24); // change counter
  first.writeUInt32BE(2, 28); // pages
  first.writeUInt32BE(1, 40); // schema cookie
  first.writeUInt32BE(4, 44); // schema format
  first.writeUInt32BE(1, 56); // UTF-8
  first.writeUInt32BE(1, 92); // version-valid-for
  first.writeUInt32BE(3_045_000, 96);
  const rootPage = { type: 1, bytes: Buffer.from([2]) };
  const sql = `CREATE TABLE ${table} (${column} INTEGER NOT NULL)`;
  fillPage(first, 100, [cell(1, [text('table'), text(table), text(table), rootPage, text(sql)])]);
  fillPage(second, 0, rows.map((row, i) => cell(i + 1, [row])));
  return Buffer.concat([first, second]);
}

const withNumber = (value: number) => database([integer(value)]);

function altered(change: (bytes: Buffer) => Buffer | void): Buffer {
  const bytes = withNumber(5);
  return change(bytes) ?? bytes;
}

// ---------------------------------------------------------------------------

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'data-folder-')));
  dir = path.join(root, 'data');
  mkdirSync(dir);
  brains = [];
  opened = [];
});

afterEach(async () => {
  for (const folder of opened) folder.close();
  await Promise.all(brains.map((brain) => brain.kill()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const SLOW = 30_000;

describe('brain number', () => {
  it('starts at 1 in an empty folder and leaves only the two databases', () => {
    const folder = openHere();
    expect(folder.brainNumber).toBe(1);
    expect(folder.path).toBe(dir);
    folder.close();
    expect(names()).toEqual(['brain.db', 'lock.db']);
  });

  it('starts at 1 in a folder that does not exist yet', () => {
    const fresh = path.join(root, 'new', 'nested');
    expect(openHere(fresh).brainNumber).toBe(1);
    expect(names(fresh)).toContain('brain.db');
  });

  it('survives a restart without rewriting brain.db', () => {
    writeFileSync(file('brain.db'), withNumber(7));
    writeFileSync(file('actions.db'), 'other state');
    openHere().close();
    const before = snapshot();
    const again = openHere();
    expect(again.brainNumber).toBe(7);
    again.close();
    expect(snapshot()['brain.db']).toBe(before['brain.db']);
    expect(snapshot()['actions.db']).toBe(before['actions.db']);
  });

  it('accepts the largest safe whole number', () => {
    writeFileSync(file('brain.db'), withNumber(Number.MAX_SAFE_INTEGER));
    expect(openHere().brainNumber).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('works in a folder whose name has characters special to URLs', () => {
    const odd = path.join(root, 'a b #1 %41 &c=d');
    openHere(odd).close();
    expect(openHere(odd).brainNumber).toBe(1);
    expect(names(odd)).toEqual(['brain.db', 'lock.db']);
  });
});

describe('interrupted first start', () => {
  it.each([
    { leftovers: ['lock.db'] },
    { leftovers: ['brain.db-new'] },
    { leftovers: ['lock.db', 'brain.db-new'] },
    { leftovers: ['lock.db', 'lock.db-journal', 'brain.db-new'] },
  ])('treats a folder holding only $leftovers as new', ({ leftovers }) => {
    for (const name of leftovers) {
      writeFileSync(file(name), name === 'brain.db-new' ? withNumber(9).subarray(0, 300) : '');
    }
    const folder = openHere();
    expect(folder.brainNumber).toBe(1);
    folder.close();
    expect(existsSync(file('brain.db'))).toBe(true);
    expect(existsSync(file('brain.db-new'))).toBe(false);
  });

  it('ignores even a complete temporary file', () => {
    writeFileSync(file('brain.db-new'), withNumber(9));
    expect(openHere().brainNumber).toBe(1);
  });

  it('refuses when another file sits beside the temporary file', () => {
    writeFileSync(file('brain.db-new'), 'half');
    writeFileSync(file('notes.txt'), 'mine');
    const before = snapshot();
    expect(refusalHere().code).toBe('missing_database');
    expect(snapshot()).toEqual(before);
  });
});

describe('lock between processes', () => {
  it('lets exactly one of eight brains win, every time', async () => {
    const racers = await Promise.all(Array.from({ length: 8 }, startBrain));
    for (let round = 0; round < 6; round++) {
      const target = path.join(root, `round-${round}`);
      const kind = round % 3;
      if (kind > 0) mkdirSync(target);
      if (kind === 2) {
        writeFileSync(path.join(target, 'lock.db'), '');
        writeFileSync(path.join(target, 'brain.db'), withNumber(4));
      }
      const outcomes = await Promise.all(racers.map((racer) => racer.open(target)));
      const winners = outcomes.flatMap((outcome, i) => (outcome.kind === 'opened' ? [i] : []));
      expect(winners, JSON.stringify(outcomes)).toHaveLength(1);
      for (const outcome of outcomes) {
        if (outcome.kind === 'opened') expect(outcome.brainNumber).toBe(kind === 2 ? 4 : 1);
        else expect(outcome).toMatchObject({ code: 'in_use' });
      }
      await racers[winners[0] ?? 0]?.close();
    }
  }, 60_000);

  it('refuses a second brain at once, names the folder and changes nothing', async () => {
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir)).toMatchObject({ kind: 'opened' });
    writeFileSync(file('actions.db'), 'other state');
    const before = snapshot();

    const outcome = await second.open(dir);
    expect(outcome).toMatchObject({ kind: 'refused', code: 'in_use' });
    expect(outcome.kind === 'refused' && outcome.message).toContain(dir);
    expect(outcome.elapsedMs).toBeLessThan(1000);
    expect(snapshot()).toEqual(before);
  }, SLOW);

  it('refuses a second brain that arrives through a link', async () => {
    const link = path.join(root, 'link');
    symlinkSync(dir, link, 'junction');
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir)).toMatchObject({ kind: 'opened' });

    const outcome = await second.open(link);
    expect(outcome).toMatchObject({ kind: 'refused', code: 'in_use' });
    expect(outcome.kind === 'refused' && outcome.message).toContain(link);

    await first.close();
    expect(await second.open(link)).toMatchObject({ kind: 'opened', brainNumber: 1 });
    expect(await first.open(dir)).toMatchObject({ kind: 'refused', code: 'in_use' });
  }, SLOW);

  it('releases the lock and keeps the number when the winner is killed', async () => {
    writeFileSync(file('brain.db'), withNumber(6));
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir)).toMatchObject({ kind: 'opened', brainNumber: 6 });
    expect(await second.open(dir)).toMatchObject({ kind: 'refused', code: 'in_use' });

    await first.kill();
    expect(first.child.signalCode).toBe('SIGKILL');
    expect(await second.open(dir)).toMatchObject({ kind: 'opened', brainNumber: 6 });
  }, SLOW);

  it('restarts after a kill on the very first run', async () => {
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir)).toMatchObject({ kind: 'opened', brainNumber: 1 });
    await first.kill();
    expect(await second.open(dir)).toMatchObject({ kind: 'opened', brainNumber: 1 });
  }, SLOW);

  it('releases the lock on a clean close while the process lives on', async () => {
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir)).toMatchObject({ kind: 'opened' });
    expect(await second.open(dir)).toMatchObject({ kind: 'refused', code: 'in_use' });

    await first.close();
    expect(first.child.exitCode).toBeNull();
    expect(await second.open(dir)).toMatchObject({ kind: 'opened', brainNumber: 1 });
  }, SLOW);

  it('keeps the lock after forced garbage collection', async () => {
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir, true)).toMatchObject({ kind: 'opened' });
    expect(await first.ask({ cmd: 'collectGarbage' })).toEqual({ kind: 'collected', collected: true });
    expect(await second.open(dir)).toMatchObject({ kind: 'refused', code: 'in_use' });
  }, SLOW);

  it.skipIf(process.platform === 'win32')('still refuses a second brain after lock.db is deleted', async () => {
    const [first, second] = await Promise.all([startBrain(), startBrain()]);
    expect(await first.open(dir)).toMatchObject({ kind: 'opened' });
    unlinkSync(file('lock.db'));

    const outcome = await second.open(dir);
    expect(outcome).toMatchObject({ kind: 'refused', code: 'in_use' });
    expect(outcome.kind === 'refused' && outcome.message).toContain(dir);

    // The refused brain must not keep the new lock.db.
    await first.close();
    expect(await first.open(dir)).toMatchObject({ kind: 'opened', brainNumber: 1 });
  }, SLOW);

  it('refuses to open the same folder twice in one process', async () => {
    const link = path.join(root, 'link');
    symlinkSync(dir, link, 'junction');
    openHere();
    expect(refusalHere(link).code).toBe('in_use');
    const other = await startBrain();
    expect(await other.open(dir)).toMatchObject({ kind: 'refused', code: 'in_use' });
  }, SLOW);

  it('allows closing twice without releasing a later lock', () => {
    const first = openHere();
    first.close();
    openHere();
    first.close();
    expect(refusalHere().code).toBe('in_use');
  });
});

describe('refusals that protect the brain number', () => {
  const damaged: [string, () => Buffer][] = [
    ['an empty file', () => Buffer.alloc(0)],
    ['text', () => Buffer.from('this is not a database '.repeat(40))],
    ['zeros', () => Buffer.alloc(4096)],
    ['a cut-off file', () => altered((bytes) => bytes.subarray(0, PAGE))],
    ['a partly cut-off page', () => altered((bytes) => bytes.subarray(0, PAGE + 100))],
    ['extra bytes at the end', () => altered((bytes) => Buffer.concat([bytes, Buffer.alloc(10)]))],
    ['a corrupt page', () => altered((bytes) => void bytes.fill(0xff, PAGE, PAGE + 20))],
    [
      'write-ahead log format',
      () =>
        altered((bytes) => {
          bytes[18] = 2;
          bytes[19] = 2;
        }),
    ],
    ['an unrelated database', () => database([integer(3)], 'other')],
    ['a missing column', () => database([integer(3)], 'brain', 'other')],
  ];
  const badNumbers: [string, () => Buffer][] = [
    ['zero', () => withNumber(0)],
    ['a negative number', () => withNumber(-3)],
    ['a fraction', () => database([real(1.5)])],
    ['text', () => database([text('abc')])],
    ['bytes', () => database([blob(Buffer.from([1, 2]))])],
    ['a number too large to be exact', () => database([integer(2n ** 60n)])],
    ['no number', () => database([])],
    ['two numbers', () => database([integer(2), integer(3)])],
  ];

  const cases: [string, string, () => void][] = [
    ['other files but no brain.db', 'missing_database', () => {}],
    ['a folder named brain.db', 'damaged_database', () => mkdirSync(file('brain.db'))],
    ...damaged.map(([name, make]): [string, string, () => void] => [
      `damaged: ${name}`,
      'damaged_database',
      () => writeFileSync(file('brain.db'), make()),
    ]),
    ...['-journal', '-wal', '-shm'].map((suffix): [string, string, () => void] => [
      `a leftover brain.db${suffix}`,
      'damaged_database',
      () => {
        writeFileSync(file('brain.db'), withNumber(3));
        writeFileSync(file(`brain.db${suffix}`), Buffer.alloc(512, 1));
      },
    ]),
    ...badNumbers.map(([name, make]): [string, string, () => void] => [
      `bad number: ${name}`,
      'bad_brain_number',
      () => writeFileSync(file('brain.db'), make()),
    ]),
  ];

  // One process serves every case. Each case proves it let go of the lock.
  let brain: Brain;
  beforeAll(async () => {
    brains = [];
    brain = await startBrain();
  }, SLOW);
  afterAll(async () => {
    await brain.kill();
  });

  describe.each([
    ['with lock.db', true],
    ['without lock.db', false],
  ])('%s', (_label, withLock) => {
    it.each(cases)('refuses %s and changes nothing', async (_name, code, prepare) => {
      if (withLock) {
        // A lock.db exactly as an earlier run leaves it.
        openHere().close();
        unlinkSync(file('brain.db'));
      }
      writeFileSync(file('actions.db'), 'other state');
      prepare();
      const before = snapshot();

      const outcome = await brain.open(dir);
      expect(outcome).toMatchObject({ kind: 'refused', code });
      expect(outcome.kind === 'refused' && outcome.message).toContain(dir);
      expect(snapshot()).toEqual(before);

      // The refusal released the lock.
      for (const name of names()) rmSync(file(name), { recursive: true });
      expect(openHere().brainNumber).toBe(1);
    }, SLOW);
  });
});

describe('lock.db', () => {
  it('is created again when missing beside a valid brain.db', () => {
    writeFileSync(file('brain.db'), withNumber(8));
    const folder = openHere();
    expect(folder.brainNumber).toBe(8);
    folder.close();
    expect(names()).toEqual(['brain.db', 'lock.db']);
  });

  it.each([
    ['text', () => writeFileSync(file('lock.db'), 'not a lock file '.repeat(50))],
    ['a database with contents', () => writeFileSync(file('lock.db'), withNumber(2))],
    ['a folder', () => mkdirSync(file('lock.db'))],
  ])('refuses a damaged lock.db (%s) and explains when deleting it is safe', (_name, prepare) => {
    writeFileSync(file('brain.db'), withNumber(3));
    prepare();
    const before = snapshot();
    const error = refusalHere();
    expect(error.code).toBe('damaged_lock');
    expect(error.message).toContain('lock.db');
    expect(error.message).toMatch(/safe to delete only when no brain is running/);
    expect(snapshot()).toEqual(before);
  });
});

describe('unusable folders', () => {
  it('refuses a relative path', () => {
    expect(() => openDataFolder('relative-data')).toThrow(/absolute/);
    expect(existsSync('relative-data')).toBe(false);
  });

  it('refuses a network path', () => {
    expect(() => openDataFolder('\\\\server\\share\\data')).toThrow(/network/);
  });

  it('refuses a path that is a file', () => {
    const target = path.join(root, 'plain');
    writeFileSync(target, 'x');
    expect(refusalHere(target).code).toBe('unavailable');
    expect(readFileSync(target, 'utf8')).toBe('x');
  });

  // SQLite silently skips the exclusive lock on a read-only file.
  it.skipIf(process.getuid?.() === 0).each(['brain.db', 'lock.db'])('refuses a read-only %s', (name) => {
    writeFileSync(file('brain.db'), withNumber(3));
    writeFileSync(file('lock.db'), '');
    chmodSync(file(name), 0o444);
    try {
      expect(refusalHere().code).toBe('unavailable');
    } finally {
      chmodSync(file(name), 0o666);
    }
  });
});
