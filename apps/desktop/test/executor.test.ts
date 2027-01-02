import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createCuaDriver } from '../src/driver.ts';
import {
  createExecutor,
  type Executor,
  type ExecutorResult,
  type ExecutorTimers,
  type TimerHandle,
} from '../src/executor.ts';
import { createFakeReader, type LiveFacts } from '../src/fake-reader.ts';
import { readCrashRecord } from '../src/crash-record.ts';
import { stopSharedWindowsHelper } from '../src/windows-helper.ts';

const fakeDriver = fileURLToPath(new URL('./fake-cua-driver.mjs', import.meta.url));

const START = 1_800_000_000_000;
const executorSrc = fileURLToPath(new URL('../src/executor.ts', import.meta.url));

type FakeTimers = ExecutorTimers & {
  advance(ms: number): void;
};

let executors: Executor[] = [];
let temps: string[] = [];

afterEach(() => {
  for (const executor of executors) executor.close();
  executors = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
  delete process.env['FAKE_DRIVER_MODE'];
  delete process.env['FAKE_DRIVER_DELAY_MS'];
  delete process.env['FAKE_DRIVER_CHUNK'];
  delete process.env['FAKE_DRIVER_CHUNK_MS'];
  delete process.env['FAKE_DRIVER_LOG'];
  delete process.env['FAKE_DRIVER_START_DELAY_MS'];
  delete process.env['FAKE_DRIVER_MODE_FILE'];
});

afterAll(() => {
  stopSharedWindowsHelper();
});

function typedFrom(log: string): string {
  try {
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { piece: string }).piece)
      .join('');
  } catch {
    return '';
  }
}

function createFakeClock(start = START) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

function createFakeTimers(): FakeTimers {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  return {
    setTimeout(callback, ms) {
      const id = nextId;
      nextId += 1;
      pending.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(handle: TimerHandle) {
      if (typeof handle === 'number') pending.delete(handle);
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: { id: number; at: number; callback: () => void } | undefined;
        for (const [id, timer] of pending) {
          if (timer.at <= target && (next === undefined || timer.at < next.at || (timer.at === next.at && id < next.id))) {
            next = { id, at: timer.at, callback: timer.callback };
          }
        }
        if (!next) break;
        pending.delete(next.id);
        now = next.at;
        next.callback();
      }
      now = target;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(runWork?: (input: { actionId: string; capability: string; args: unknown; signal: AbortSignal }) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string }) {
  const clock = createFakeClock();
  const timers = createFakeTimers();
  const results: ExecutorResult[] = [];
  const executor = createExecutor({
    stateDir: 'unused',
    now: clock.now,
    timers,
    ...(runWork !== undefined ? { runWork } : {}),
    onResult(result) {
      results.push(result);
    },
  });
  executors.push(executor);
  executor.start();
  return { executor, clock, timers, results };
}

describe('desktop executor', () => {
  it('uses the shared body-kit executor machine', () => {
    const source = readFileSync(executorSrc, 'utf8');
    expect(source).toMatch(/from 'body-kit'/);
    expect(source).toMatch(/startExecutor/);
    expect(source).toMatch(/transitionExecutor/);
    expect(source).not.toMatch(/createMachine/);
    expect(source).not.toMatch(/from 'xstate'/);
  });

  it('reports stopped when work finishes during a stop', async () => {
    const hold = deferred<{ ok: boolean }>();
    const h = harness(() => hold.promise);
    h.executor.handleAct({
      actionId: 'run-1',
      capability: 'desktop.type_note',
      args: { name: 'groceries', text: 'milk' },
      expiresAt: h.clock.now() + 10_000,
    });
    h.executor.stop();
    expect(h.results).toEqual([]);
    hold.resolve({ ok: true });
    await expect.poll(() => h.results).toEqual([{ actionId: 'run-1', ok: false, code: 'stopped' }]);
  });

  it('refuses a new action during a stop', async () => {
    const hold = deferred<{ ok: boolean }>();
    const h = harness(() => hold.promise);
    h.executor.handleAct({
      actionId: 'run-1',
      capability: 'desktop.type_note',
      args: { name: 'groceries', text: 'milk' },
      expiresAt: h.clock.now() + 10_000,
    });
    h.executor.stop();
    h.executor.handleAct({
      actionId: 'new-1',
      capability: 'desktop.save_note',
      args: { name: 'groceries' },
      expiresAt: h.clock.now() + 10_000,
    });
    expect(h.results).toEqual([{ actionId: 'new-1', ok: false, code: 'stopped' }]);
    hold.resolve({ ok: true });
    await expect.poll(() => h.results).toContainEqual({ actionId: 'run-1', ok: false, code: 'stopped' });
  });

  it('expires an action while queued and while running', async () => {
    const hold = deferred<{ ok: boolean }>();
    const h = harness((input) => (input.actionId === 'run-1' ? hold.promise : { ok: true }));
    h.executor.handleAct({
      actionId: 'run-1',
      capability: 'desktop.type_note',
      args: { name: 'groceries', text: 'milk' },
      expiresAt: h.clock.now() + 100,
    });
    h.executor.handleAct({
      actionId: 'queued-1',
      capability: 'desktop.save_note',
      args: { name: 'groceries' },
      expiresAt: h.clock.now() + 40,
    });
    h.clock.advance(40);
    h.timers.advance(40);
    expect(h.results).toContainEqual({ actionId: 'queued-1', ok: false, code: 'expired' });
    expect(h.results.some((item) => item.actionId === 'run-1')).toBe(false);

    h.clock.advance(60);
    h.timers.advance(60);
    hold.resolve({ ok: true });
    await expect.poll(() => h.results).toContainEqual({ actionId: 'run-1', ok: false, code: 'expired' });
  });
});

const APP = {
  program: 'Notepad.exe',
  packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
  publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
};

const LIVE: LiveFacts = {
  pid: 11,
  window: '22',
  windowClass: 'Notepad',
  windowTitle: 'groceries.txt - Notepad',
  controlType: 'ControlType.Document',
  controlName: 'Text editor',
  controlClass: 'RichEditD2DPT',
  ...APP,
  programPath: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_8wekyb3d8bbwe\\Notepad\\Notepad.exe',
  text: '',
};

function approved(extra: Record<string, string> = {}) {
  return {
    name: 'groceries',
    text: 'milk and eggs',
    effect: 'type',
    window: '22',
    windowClass: 'Notepad',
    windowTitle: 'groceries.txt - Notepad',
    controlType: 'ControlType.Document',
    controlName: 'Text editor',
    controlClass: 'RichEditD2DPT',
    ...APP,
    ...extra,
  };
}

function noteHarness(options?: {
  facts?: LiveFacts;
  delayMs?: number;
  tab?: boolean;
  lookupApp?: () => Promise<typeof APP>;
  openNote?: () => Promise<{ pid: number; windowId: number } | { tab: true }>;
}) {
  const noteDir = mkdtempSync(path.join(tmpdir(), 'desktop-note-'));
  temps.push(noteDir);
  const log = path.join(noteDir, 'typed.jsonl');
  const modeFile = path.join(noteDir, 'mode.txt');
  writeFileSync(modeFile, 'ok\n');
  process.env['FAKE_DRIVER_LOG'] = log;
  process.env['FAKE_DRIVER_MODE_FILE'] = modeFile;
  process.env['FAKE_DRIVER_DELAY_MS'] = '15';
  process.env['FAKE_DRIVER_CHUNK'] = '1000';
  process.env['FAKE_DRIVER_CHUNK_MS'] = '0';
  const clock = createFakeClock();
  const timers = createFakeTimers();
  const results: ExecutorResult[] = [];
  const drivers: Array<ReturnType<typeof createCuaDriver>> = [];
  const reader = createFakeReader({
    facts: options?.facts ?? LIVE,
    ...(options?.delayMs !== undefined ? { delayMs: options.delayMs } : {}),
    ...(options?.tab !== undefined ? { tab: options.tab } : {}),
  });
  const executor = createExecutor({
    stateDir: noteDir,
    noteDir,
    now: clock.now,
    timers,
    reader,
    createDriver: () => {
      const driver = createCuaDriver(fakeDriver);
      drivers.push(driver);
      return driver;
    },
    lookupApp: options?.lookupApp ?? (() => Promise.resolve(APP)),
    openNote: options?.openNote ?? (() => Promise.resolve(options?.tab ? { tab: true } : { pid: 11, windowId: 22 })),
    onResult(result) {
      results.push(result);
    },
  });
  executors.push(executor);
  executor.start();
  return {
    executor,
    clock,
    timers,
    results,
    drivers,
    reader,
    noteDir,
    log,
    typed: () => typedFrom(log),
    hang: () => writeFileSync(modeFile, 'hang\n'),
    gone: () => drivers.every((driver) => driver.gone()),
  };
}

describe('desktop recheck', () => {
  it('types into a matching editor', async () => {
    const h = noteHarness();
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok)).toBe(true);
    h.executor.handleAct({
      actionId: 'open-1',
      capability: 'desktop.open_note',
      args: { name: 'groceries', effect: 'open', ...APP },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'open-1' && item.ok), { timeout: 5_000 }).toBe(true);
    h.executor.handleAct({
      actionId: 'type-1',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'type-1' && item.ok), { timeout: 5_000 }).toBe(true);
    expect(h.typed()).toContain('milk and eggs');
    expect(readCrashRecord(h.noteDir)?.actionIds).toEqual(['open-1']);
  });

  it('refuses type_note when a live fact is missing', async () => {
    const h = noteHarness({ facts: { ...LIVE, packageFamily: undefined } });
    h.executor.handleAct({
      actionId: 'type-missing',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results[0]).toMatchObject({ actionId: 'type-missing', ok: false });
    expect(h.typed()).toBe('');
  });

  it('returns already_exists when the note file is already there', async () => {
    const h = noteHarness();
    writeFileSync(path.join(h.noteDir, 'groceries.txt'), 'keep me');
    h.executor.handleAct({
      actionId: 'create-exists',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results[0]).toMatchObject({
      actionId: 'create-exists',
      ok: false,
      detail: 'already_exists',
    });
    expect(readFileSync(path.join(h.noteDir, 'groceries.txt'), 'utf8')).toBe('keep me');
  });

  it('returns name_not_allowed for an unsafe note name', async () => {
    const h = noteHarness();
    h.executor.handleAct({
      actionId: 'create-bad',
      capability: 'desktop.create_note',
      args: { name: 'CON', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results[0]).toMatchObject({
      actionId: 'create-bad',
      ok: false,
      detail: 'name_not_allowed',
    });
  });

  it('returns window_changed when the live window does not match', async () => {
    const h = noteHarness({ facts: { ...LIVE, window: '99' } });
    h.executor.handleAct({
      actionId: 'type-changed',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results[0]).toMatchObject({
      actionId: 'type-changed',
      ok: false,
      detail: 'window_changed',
    });
  });

  it.each(['window', 'controlType', 'controlClass', 'packageFamily', 'publisher'] as const)(
    'refuses type_note when the live %s changed',
    async (key) => {
      const h = noteHarness({
        facts: { ...LIVE, [key]: key === 'window' ? '99' : 'changed' },
      });
      h.executor.handleAct({
        actionId: 'type-bad',
        capability: 'desktop.type_note',
        args: approved(),
        expiresAt: h.clock.now() + 10_000,
      });
      await expect.poll(() => h.results[0]).toMatchObject({ actionId: 'type-bad', ok: false });
      expect(h.typed()).toBe('');
    },
  );

  it('types then saves when the title starts with * until save', async () => {
    const h = noteHarness({ facts: { ...LIVE, windowTitle: '*groceries.txt - Notepad' } });
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok)).toBe(true);
    h.executor.handleAct({
      actionId: 'open-1',
      capability: 'desktop.open_note',
      args: { name: 'groceries', effect: 'open', ...APP },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'open-1' && item.ok), { timeout: 5_000 }).toBe(true);
    h.executor.handleAct({
      actionId: 'type-1',
      capability: 'desktop.type_note',
      args: approved({ windowTitle: '*groceries.txt - Notepad' }),
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'type-1' && item.ok), { timeout: 5_000 }).toBe(true);
    h.reader.setFacts({ ...LIVE, windowTitle: '*groceries.txt - Notepad', text: 'milk and eggs' });
    h.executor.handleAct({
      actionId: 'save-1',
      capability: 'desktop.save_note',
      args: {
        name: 'groceries',
        effect: 'save',
        window: '22',
        windowClass: 'Notepad',
        windowTitle: '*groceries.txt - Notepad',
        controlType: 'ControlType.Document',
        controlName: 'Text editor',
        controlClass: 'RichEditD2DPT',
        ...APP,
      },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'save-1' && item.ok)).toBe(true);
  });

  it('refuses a slow reader without delaying stop', async () => {
    const h = noteHarness({ delayMs: 800 });
    const started = Date.now();
    h.executor.handleAct({
      actionId: 'type-slow',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 10_000,
    });
    h.executor.stop();
    expect(Date.now() - started).toBeLessThan(200);
    await expect.poll(() => h.results.some((item) => item.actionId === 'type-slow')).toBe(true);
    expect(h.typed()).toBe('');
  });

  it('returns only yes or no from check_note', async () => {
    const h = noteHarness({ facts: { ...LIVE, text: 'milk and eggs' } });
    writeFileSync(path.join(h.noteDir, 'groceries.txt'), 'milk and eggs');
    h.executor.handleAct({
      actionId: 'check-1',
      capability: 'desktop.check_note',
      args: approved({ effect: 'check' }),
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results[0]).toMatchObject({ actionId: 'check-1', ok: true, detail: 'yes' });
    expect(JSON.stringify(h.results[0])).not.toContain('milk and eggs');
  });

  it('refuses a tab in an existing window', async () => {
    const h = noteHarness({ tab: true });
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok)).toBe(true);
    h.executor.handleAct({
      actionId: 'open-1',
      capability: 'desktop.open_note',
      args: { name: 'groceries', effect: 'open', ...APP },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.find((item) => item.actionId === 'open-1')).toMatchObject({
      ok: false,
    });
    expect(h.results.find((item) => item.actionId === 'open-1')?.detail ?? '').toMatch(/tab|setting/i);
  });

  it('does not type an expired action', async () => {
    const h = noteHarness();
    h.executor.handleAct({
      actionId: 'type-late',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now(),
    });
    expect(h.results).toEqual([{ actionId: 'type-late', ok: false, code: 'expired' }]);
    expect(h.typed()).toBe('');
  });

  it('ends the driver before the stopped result', async () => {
    const h = noteHarness({ delayMs: 300 });
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok)).toBe(true);
    h.executor.handleAct({
      actionId: 'open-1',
      capability: 'desktop.open_note',
      args: { name: 'groceries', effect: 'open', ...APP },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'open-1' && item.ok), { timeout: 5_000 }).toBe(true);
    h.executor.handleAct({
      actionId: 'type-1',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 10_000,
    });
    h.executor.stop();
    expect(h.gone()).toBe(true);
    await expect.poll(() => h.results.find((item) => item.actionId === 'type-1')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
    expect(readCrashRecord(h.noteDir)).toBeUndefined();
  });
});

async function openNote(h: ReturnType<typeof noteHarness>) {
  h.executor.handleAct({
    actionId: 'create-1',
    capability: 'desktop.create_note',
    args: { name: 'groceries', effect: 'create' },
    expiresAt: h.clock.now() + 10_000,
  });
  await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok), { timeout: 5_000 }).toBe(true);
  h.executor.handleAct({
    actionId: 'open-1',
    capability: 'desktop.open_note',
    args: { name: 'groceries', effect: 'open', ...APP },
    expiresAt: h.clock.now() + 10_000,
  });
  await expect.poll(() => h.results.some((item) => item.actionId === 'open-1' && item.ok), { timeout: 5_000 }).toBe(true);
}

describe('desktop stop paths', () => {
  it('ends the driver on stop during typing and accepts later work', async () => {
    const h = noteHarness();
    await openNote(h);
    h.hang();
    h.executor.handleAct({
      actionId: 'type-1',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    h.executor.stop();
    expect(h.gone()).toBe(true);
    await expect.poll(() => h.results.find((item) => item.actionId === 'type-1')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
    writeFileSync(path.join(h.noteDir, 'mode.txt'), 'ok\n');
    h.executor.handleAct({
      actionId: 'create-2',
      capability: 'desktop.create_note',
      args: { name: 'later', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-2' && item.ok)).toBe(true);
  });

  it('ends the driver when the brain is lost', async () => {
    const h = noteHarness();
    await openNote(h);
    h.executor.disconnect();
    expect(h.gone()).toBe(true);
  });

  it('ends the driver when a running action expires', async () => {
    const h = noteHarness();
    await openNote(h);
    h.hang();
    h.executor.handleAct({
      actionId: 'type-exp',
      capability: 'desktop.type_note',
      args: approved(),
      expiresAt: h.clock.now() + 80,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.clock.advance(80);
    h.timers.advance(80);
    expect(h.gone()).toBe(true);
    await expect.poll(() => h.results.find((item) => item.actionId === 'type-exp')).toMatchObject({
      ok: false,
      code: 'expired',
    });
  });

  it('ends the driver when the program closes', async () => {
    const h = noteHarness();
    await openNote(h);
    h.executor.close();
    expect(h.gone()).toBe(true);
  });

  it('does not start the driver after a stop while Notepad is opening', async () => {
    let release: (() => void) | undefined;
    const h = noteHarness({
      openNote: () =>
        new Promise((resolve) => {
          release = () => resolve({ pid: 11, windowId: 22 });
        }),
    });
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok)).toBe(true);
    h.executor.handleAct({
      actionId: 'open-1',
      capability: 'desktop.open_note',
      args: { name: 'groceries', effect: 'open', ...APP },
      expiresAt: h.clock.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.executor.stop();
    release?.();
    await expect.poll(() => h.results.find((item) => item.actionId === 'open-1')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
    expect(h.drivers).toEqual([]);
  });

  it('ends the driver when stop arrives while it is starting', async () => {
    process.env['FAKE_DRIVER_START_DELAY_MS'] = '400';
    const h = noteHarness();
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.results.some((item) => item.actionId === 'create-1' && item.ok)).toBe(true);
    h.executor.handleAct({
      actionId: 'open-1',
      capability: 'desktop.open_note',
      args: { name: 'groceries', effect: 'open', ...APP },
      expiresAt: h.clock.now() + 10_000,
    });
    await expect.poll(() => h.drivers.length).toBe(1);
    h.executor.stop();
    expect(h.gone()).toBe(true);
    await expect.poll(() => h.results.find((item) => item.actionId === 'open-1')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
  });

  it('stops during create_note', async () => {
    const h = noteHarness({
      lookupApp: () => new Promise(() => {}),
    });
    h.executor.handleAct({
      actionId: 'create-1',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.executor.stop();
    await expect.poll(() => h.results.find((item) => item.actionId === 'create-1')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
  });

  it('stops during the Notepad lookup', async () => {
    const h = noteHarness({
      lookupApp: () => new Promise(() => {}),
    });
    h.executor.handleAct({
      actionId: 'create-look',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
      expiresAt: h.clock.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.executor.stop();
    await expect.poll(() => h.results.find((item) => item.actionId === 'create-look')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
  });

  it('stops during save', async () => {
    const h = noteHarness({ facts: { ...LIVE, windowTitle: '*groceries.txt - Notepad' } });
    await openNote(h);
    h.hang();
    h.executor.handleAct({
      actionId: 'save-1',
      capability: 'desktop.save_note',
      args: {
        name: 'groceries',
        effect: 'save',
        window: '22',
        windowClass: 'Notepad',
        windowTitle: '*groceries.txt - Notepad',
        controlType: 'ControlType.Document',
        controlName: 'Text editor',
        controlClass: 'RichEditD2DPT',
        ...APP,
      },
      expiresAt: h.clock.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    h.executor.stop();
    expect(h.gone()).toBe(true);
    await expect.poll(() => h.results.find((item) => item.actionId === 'save-1')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
  });

  it('stops during check', async () => {
    const h = noteHarness({ delayMs: 800, facts: { ...LIVE, text: 'milk and eggs' } });
    writeFileSync(path.join(h.noteDir, 'groceries.txt'), 'milk and eggs');
    h.executor.handleAct({
      actionId: 'check-stop',
      capability: 'desktop.check_note',
      args: approved({ effect: 'check' }),
      expiresAt: h.clock.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.executor.stop();
    await expect.poll(() => h.results.find((item) => item.actionId === 'check-stop')).toMatchObject({
      ok: false,
      code: 'stopped',
    });
  });
});

