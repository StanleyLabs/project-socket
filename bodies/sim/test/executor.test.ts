import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RECORD_NAME,
  createExecutor,
  type Executor,
  type ExecutorProgress,
  type ExecutorResult,
  type ExecutorTimers,
  type TimerHandle,
} from '../src/executor.ts';
import { SIM_CAPABILITIES } from '../src/capabilities.ts';

const SECRET = 'never-store-this-argument';
const START = 1_800_000_000_000;

type FakeTimers = ExecutorTimers & {
  advance(ms: number): void;
  pendingCount(): number;
};

let temps: string[] = [];
let executors: Executor[] = [];

afterEach(() => {
  for (const executor of executors) executor.close();
  executors = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function tempDir(prefix = 'sim-exec-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function createFakeClock(start = START) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    set(value: number) {
      now = value;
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
    pendingCount() {
      return pending.size;
    },
  };
}

function heldCount(executor: Executor): number {
  return (executor as Executor & { heldCount(): number }).heldCount();
}

function recordPath(stateDir: string): string {
  return path.join(stateDir, RECORD_NAME);
}

function readRecord(stateDir: string): string | null {
  try {
    return readFileSync(recordPath(stateDir), 'utf8');
  } catch {
    return null;
  }
}

function harness(options?: {
  stateDir?: string;
  abortEndMs?: number;
  runWork?: (input: { actionId: string; capability: string; args: unknown }) => { ok: boolean; detail?: string };
}) {
  const stateDir = options?.stateDir ?? tempDir();
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    // A file standing in for the folder is used to force a save failure.
  }
  const clock = createFakeClock();
  const timers = createFakeTimers();
  const results: ExecutorResult[] = [];
  const progress: ExecutorProgress[] = [];
  const problems: string[] = [];
  const recordWhenResult: Array<string | null> = [];
  let ready = 0;
  const executor = createExecutor({
    stateDir,
    now: clock.now,
    timers,
    abortEndMs: options?.abortEndMs ?? 0,
    ...(options?.runWork !== undefined ? { runWork: options.runWork } : {}),
    onResult(result) {
      recordWhenResult.push(readRecord(stateDir));
      results.push(result);
    },
    onProgress(update) {
      progress.push(update);
    },
    onReady() {
      ready += 1;
    },
    onProblem(message) {
      problems.push(message);
    },
  });
  executors.push(executor);
  return { executor, stateDir, clock, timers, results, progress, problems, ready: () => ready, recordWhenResult };
}

function act(
  executor: Executor,
  actionId: string,
  capability: string,
  args: unknown,
  expiresAt: number,
) {
  executor.handleAct({ actionId, capability, args, expiresAt });
}

describe('sim capabilities', () => {
  it('lists echo, wait, send and unlisted with the planned risks', () => {
    expect(SIM_CAPABILITIES.map((item) => [item.name, item.risk])).toEqual([
      ['sim.echo', 'safe'],
      ['sim.wait', 'safe'],
      ['sim.send', 'ask'],
      ['sim.unlisted', 'safe'],
    ]);
  });
});

describe('sim executor', () => {
  it('reports ready only after leftovers are cleared', () => {
    const stateDir = tempDir();
    writeFileSync(
      recordPath(stateDir),
      JSON.stringify({ actionId: 'old-1', capability: 'sim.wait' }),
    );
    const h = harness({ stateDir });
    expect(h.ready()).toBe(0);
    h.executor.start();
    expect(h.ready()).toBe(1);
    expect(readRecord(stateDir)).toBeNull();
    act(h.executor, 'new-1', 'sim.echo', { text: 'hi' }, h.clock.now() + 10_000);
    expect(h.results).toEqual([{ actionId: 'new-1', ok: true, detail: 'hi' }]);
  });

  it('reports a damaged record, clears it, and still becomes ready', () => {
    const stateDir = tempDir();
    writeFileSync(recordPath(stateDir), '{not json');
    const h = harness({ stateDir });
    h.executor.start();
    expect(h.problems.join('\n')).toMatch(/record/i);
    expect(readRecord(stateDir)).toBeNull();
    expect(h.ready()).toBe(1);
    act(h.executor, 'after-damage', 'sim.echo', { text: 'ok' }, h.clock.now() + 10_000);
    expect(h.results[0]).toMatchObject({ actionId: 'after-damage', ok: true });
  });

  it('saves the record before work starts and never stores arguments', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'wait-1', 'sim.wait', { ms: 5_000 }, h.clock.now() + 10_000);
    act(h.executor, 'echo-secret', 'sim.echo', { text: SECRET }, h.clock.now() + 10_000);
    const record = readRecord(h.stateDir);
    expect(record).not.toBeNull();
    expect(record).toContain('wait-1');
    expect(record).not.toContain(SECRET);
    expect(h.results).toEqual([]);
    expect(readdirSync(h.stateDir).some((name) => name.endsWith('-new') || name.endsWith('.tmp'))).toBe(false);
  });

  it('deletes the record once work has ended and before the result is sent', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'echo-1', 'sim.echo', { text: SECRET }, h.clock.now() + 10_000);
    expect(h.results).toEqual([{ actionId: 'echo-1', ok: true, detail: SECRET }]);
    expect(readRecord(h.stateDir)).toBeNull();
    expect(h.recordWhenResult).toEqual([null]);
  });

  it('does not start work and returns error if the record cannot be saved', () => {
    const stateDir = tempDir();
    const blocked = path.join(stateDir, 'not-a-folder');
    writeFileSync(blocked, 'nope');
    const h = harness({ stateDir: blocked });
    h.executor.start();
    act(h.executor, 'echo-fail', 'sim.echo', { text: SECRET }, h.clock.now() + 10_000);
    expect(h.results).toEqual([{ actionId: 'echo-fail', ok: false, code: 'error' }]);
    expect(h.progress).toEqual([]);
  });

  it('returns unsupported for an unknown capability and invalid for bad arguments', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'unk', 'sim.missing', {}, h.clock.now() + 10_000);
    act(h.executor, 'bad', 'sim.echo', { text: 1 }, h.clock.now() + 10_000);
    act(h.executor, 'extra', 'sim.echo', { text: 'ok', extra: true }, h.clock.now() + 10_000);
    expect(h.results).toEqual([
      { actionId: 'unk', ok: false, code: 'unsupported' },
      { actionId: 'bad', ok: false, code: 'invalid' },
      { actionId: 'extra', ok: false, code: 'invalid' },
    ]);
  });

  it('returns error when work throws', () => {
    const h = harness({
      runWork() {
        throw new Error('work exploded');
      },
    });
    h.executor.start();
    act(h.executor, 'boom', 'sim.echo', { text: 'x' }, h.clock.now() + 10_000);
    expect(h.results).toEqual([{ actionId: 'boom', ok: false, code: 'error' }]);
    expect(readRecord(h.stateDir)).toBeNull();
  });

  it('expires an action on arrival, while queued, and while running', () => {
    const h = harness({ abortEndMs: 25 });
    h.executor.start();
    act(h.executor, 'late', 'sim.echo', { text: 'x' }, h.clock.now());
    expect(h.results).toEqual([{ actionId: 'late', ok: false, code: 'expired' }]);

    act(h.executor, 'run', 'sim.wait', { ms: 20_000 }, h.clock.now() + 100);
    act(h.executor, 'queued', 'sim.echo', { text: 'q' }, h.clock.now() + 40);
    h.clock.advance(40);
    h.timers.advance(40);
    expect(h.results).toContainEqual({ actionId: 'queued', ok: false, code: 'expired' });
    expect(h.results.some((item) => item.actionId === 'run')).toBe(false);

    h.clock.advance(60);
    h.timers.advance(60);
    expect(h.results.some((item) => item.actionId === 'run')).toBe(false);
    h.clock.advance(25);
    h.timers.advance(25);
    expect(h.results).toContainEqual({ actionId: 'run', ok: false, code: 'expired' });
  });

  it('does not send a stopped result until the work has ended', () => {
    const h = harness({ abortEndMs: 40 });
    h.executor.start();
    act(h.executor, 'wait-stop', 'sim.wait', { ms: 5_000 }, h.clock.now() + 10_000);
    h.executor.stop();
    expect(h.results).toEqual([]);
    h.clock.advance(39);
    h.timers.advance(39);
    expect(h.results).toEqual([]);
    h.clock.advance(1);
    h.timers.advance(1);
    expect(h.results).toEqual([{ actionId: 'wait-stop', ok: false, code: 'stopped' }]);
    expect(readRecord(h.stateDir)).toBeNull();
  });

  it('runs the same actionId only once and resends the stored result', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'same', 'sim.echo', { text: 'one' }, h.clock.now() + 10_000);
    act(h.executor, 'same', 'sim.echo', { text: 'two' }, h.clock.now() + 10_000);
    expect(h.results).toEqual([
      { actionId: 'same', ok: true, detail: 'one' },
      { actionId: 'same', ok: true, detail: 'one' },
    ]);
  });

  it('keeps the first queued act when a copy with the same actionId arrives', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'run', 'sim.wait', { ms: 5_000 }, h.clock.now() + 10_000);
    act(h.executor, 'queued', 'sim.echo', { text: 'first' }, h.clock.now() + 50);
    act(h.executor, 'queued', 'sim.echo', { text: 'second' }, h.clock.now() + 10_000);
    h.clock.advance(50);
    h.timers.advance(50);
    expect(h.results).toContainEqual({ actionId: 'queued', ok: false, code: 'expired' });
    expect(h.results.some((item) => item.actionId === 'queued' && item.ok)).toBe(false);
  });

  it('forgets arguments, capability and expiry after a result, a refusal, or a disconnect', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'done', 'sim.echo', { text: 'hi' }, h.clock.now() + 10_000);
    expect(heldCount(h.executor)).toBe(0);

    act(h.executor, 'bad', 'sim.echo', { text: 1 }, h.clock.now() + 10_000);
    act(h.executor, 'missing', 'sim.missing', {}, h.clock.now() + 10_000);
    expect(heldCount(h.executor)).toBe(0);

    act(h.executor, 'late', 'sim.echo', { text: 'x' }, h.clock.now());
    expect(h.results).toContainEqual({ actionId: 'late', ok: false, code: 'expired' });
    expect(heldCount(h.executor)).toBe(0);

    const stopping = harness({ abortEndMs: 40 });
    stopping.executor.start();
    act(stopping.executor, 'wait', 'sim.wait', { ms: 5_000 }, stopping.clock.now() + 10_000);
    act(stopping.executor, 'queued', 'sim.echo', { text: 'q' }, stopping.clock.now() + 10_000);
    expect(heldCount(stopping.executor)).toBe(2);
    stopping.executor.stop();
    expect(heldCount(stopping.executor)).toBe(1);
    stopping.clock.advance(40);
    stopping.timers.advance(40);
    expect(stopping.results).toContainEqual({ actionId: 'wait', ok: false, code: 'stopped' });
    expect(heldCount(stopping.executor)).toBe(0);

    act(h.executor, 'run-2', 'sim.wait', { ms: 5_000 }, h.clock.now() + 10_000);
    act(h.executor, 'queued-2', 'sim.echo', { text: 'q2' }, h.clock.now() + 10_000);
    h.executor.disconnect();
    expect(heldCount(h.executor)).toBe(0);
  });

  it('leaves nothing held after 10,000 refused actions', () => {
    const h = harness();
    h.executor.start();
    for (let index = 0; index < 10_000; index += 1) {
      act(h.executor, `refuse-${index}`, 'sim.echo', { text: 1 }, h.clock.now() + 10_000);
    }
    expect(h.results).toHaveLength(10_000);
    expect(heldCount(h.executor)).toBe(0);
  });

  it('lets sim.wait run for up to 60 seconds and reports progress', () => {
    const h = harness();
    h.executor.start();
    act(h.executor, 'too-long', 'sim.wait', { ms: 60_001 }, h.clock.now() + 70_000);
    expect(h.results).toEqual([{ actionId: 'too-long', ok: false, code: 'invalid' }]);

    act(h.executor, 'wait-ok', 'sim.wait', { ms: 1_000 }, h.clock.now() + 10_000);
    expect(h.progress.some((item) => item.actionId === 'wait-ok' && item.state === 'active')).toBe(true);
    expect(h.results).toEqual([{ actionId: 'too-long', ok: false, code: 'invalid' }]);
    h.clock.advance(1_000);
    h.timers.advance(1_000);
    expect(h.results).toContainEqual({ actionId: 'wait-ok', ok: true });
    expect(h.progress.some((item) => item.actionId === 'wait-ok' && item.state === 'done')).toBe(true);
  });

  it('uses one injected timer for the next expiry', () => {
    const h = harness();
    h.executor.start();
    expect(h.timers.pendingCount()).toBe(0);
    act(h.executor, 'run', 'sim.wait', { ms: 5_000 }, h.clock.now() + 8_000);
    act(h.executor, 'queued', 'sim.wait', { ms: 1_000 }, h.clock.now() + 3_000);
    expect(h.timers.pendingCount()).toBe(1);
  });
});
