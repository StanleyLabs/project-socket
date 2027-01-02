import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createExecutor,
  type Executor,
  type ExecutorResult,
  type ExecutorTimers,
  type TimerHandle,
} from '../src/executor.ts';

const START = 1_800_000_000_000;
const executorSrc = fileURLToPath(new URL('../src/executor.ts', import.meta.url));

type FakeTimers = ExecutorTimers & {
  advance(ms: number): void;
};

let executors: Executor[] = [];

afterEach(() => {
  for (const executor of executors) executor.close();
  executors = [];
});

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
