import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Capability } from 'protocol';
import { createRuns } from '../src/actions/runs.ts';
import { createBrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import {
  ActionLogError,
  openActionLog,
  type ActionLog,
  type ActionLogErrorCode,
  type LogEntry,
  type NewLogEntry,
} from '../src/log/action-log.ts';
import { loadPolicy } from '../src/policy/cedar.ts';
import { createDispatcher, type BodyLink, type DispatcherLog } from '../src/actions/dispatcher.ts';

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));
const START = 1_800_000_000_000;

const ECHO: Capability = {
  name: 'sim.echo',
  description: 'Echo',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
};

let folders: DataFolder[] = [];
let logs: ActionLog[] = [];
let buses: EventBus[] = [];
let temps: string[] = [];

afterEach(() => {
  for (const bus of buses) bus.close();
  buses = [];
  for (const log of logs) log.close();
  logs = [];
  for (const folder of folders) folder.close();
  folders = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function memoryLog() {
  const stored: LogEntry[] = [];
  let seq = 0;
  return {
    entries() {
      return stored;
    },
    append(entry: NewLogEntry) {
      seq += 1;
      const row: LogEntry = {
        seq,
        brainTime: 0,
        wallTime: '',
        kind: entry.kind,
        actionId: entry.actionId ?? null,
        bodyId: entry.bodyId ?? null,
        runId: entry.runId ?? null,
        capability: entry.capability ?? null,
        args: entry.args ?? null,
        detail: entry.detail ?? null,
      };
      stored.push(row);
      return row;
    },
    appendMany(entries: NewLogEntry[]) {
      return entries.map((entry) => this.append(entry));
    },
  };
}

function wrapLog(real: {
  append(entry: NewLogEntry): { seq: number };
  appendMany?(entries: NewLogEntry[]): { seq: number }[];
  entries(): LogEntry[];
}) {
  let fail: ActionLogErrorCode | null = null;
  let failKind: string | null = null;
  let failIndex: number | null = null;
  const written: NewLogEntry[] = [];
  const manyCalls: NewLogEntry[][] = [];
  const failIfNeeded = (entry: NewLogEntry, index: number) => {
    if (!fail) return;
    if (failKind !== null && entry.kind !== failKind) return;
    if (failIndex !== null && index !== failIndex) return;
    const error = new ActionLogError(fail, `forced ${fail} on entry ${index}`);
    (error as ActionLogError & { index: number }).index = index;
    if (fail === 'invalid' && failIndex !== null) {
      fail = null;
      failKind = null;
      failIndex = null;
    }
    throw error;
  };
  const log: DispatcherLog = {
    append(entry) {
      failIfNeeded(entry, 0);
      written.push(entry);
      return real.append(entry);
    },
    appendMany(entries) {
      manyCalls.push(entries);
      for (let i = 0; i < entries.length; i += 1) failIfNeeded(entries[i]!, i);
      const saved =
        typeof real.appendMany === 'function' ? real.appendMany(entries) : entries.map((entry) => real.append(entry));
      written.push(...entries);
      return saved;
    },
  };
  return {
    log,
    written,
    manyCalls,
    failNext(code: ActionLogErrorCode, kind: string | null = null, index: number | null = null) {
      fail = code;
      failKind = kind;
      failIndex = index;
    },
    allow() {
      fail = null;
      failKind = null;
      failIndex = null;
    },
  };
}

function harness(options?: { memoryLog?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'log-failure-'));
  temps.push(dir);
  const clock = createBrainClock({ wallMs: () => START, monoMs: () => 0 });
  const folder = openDataFolder(dir);
  folders.push(folder);
  const real = options?.memoryLog ? memoryLog() : openActionLog(folder, clock);
  if (!options?.memoryLog) logs.push(real as ActionLog);
  const wrapped = wrapLog(real);
  const bus = createEventBus({ onError: () => {} });
  buses.push(bus);
  const runs = createRuns();
  const sent: string[] = [];
  const errors: unknown[] = [];
  const finished: string[] = [];
  bus.subscribe('actionFinished', (event) => {
    finished.push(event.actionId);
  });
  const bodies: BodyLink = {
    lookup(bodyId) {
      if (bodyId !== 'sim-1') return undefined;
      return { kind: 'sim', capabilities: [ECHO], canTakeActions: true };
    },
    sendAct(_bodyId, message) {
      sent.push(message.actionId);
      return 'sent';
    },
    stopAll() {
      return [];
    },
    stopBody() {
      return [];
    },
  };
  const dispatcher = createDispatcher({
    clock,
    log: wrapped.log,
    bus,
    runs,
    policy: loadPolicy(defaultPolicyPath),
    bodies,
    onError: (error) => errors.push(error),
  });
  const runId = runs.start();
  return {
    clock,
    real,
    wrapped,
    dispatcher,
    runId,
    sent,
    errors,
    finished,
    request() {
      return dispatcher.request(runId, 'sim-1', 'sim.echo', {}, clock.now() + 60_000);
    },
  };
}

function kinds(entries: LogEntry[]): string[] {
  return entries.map((entry) => entry.kind);
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('log failure', () => {
  it('sends nothing when the sent write fails, and refuses later requests with log_unavailable', async () => {
    const h = harness();
    h.wrapped.failNext('write_failed');
    const first = h.request();
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'log_unavailable' });
    expect(h.sent).toEqual([]);

    const blocked = h.request();
    await expect(blocked.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'log_unavailable' });
    expect(h.real.entries().filter((entry) => entry.kind === 'refused')).toHaveLength(0);
    expect(h.sent).toEqual([]);
  });

  it('writes one skip count when the log works again, then accepts requests', async () => {
    const h = harness();
    h.wrapped.failNext('write_failed');
    await h.request().outcome;
    await h.request().outcome;
    await h.request().outcome;
    expect(h.real.entries().some((entry) => entry.kind === 'log_unavailable')).toBe(false);

    h.wrapped.allow();
    h.dispatcher.flush();
    const skip = h.real.entries().find((entry) => entry.kind === 'log_unavailable');
    expect(skip?.detail).toMatch(/2/);
    const next = h.request();
    expect(h.sent).toHaveLength(1);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: next.actionId, ok: true });
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('resolves an unsaved outcome at once and publishes only after it is saved', async () => {
    const h = harness();
    const pending = h.request();
    expect(h.sent).toEqual([pending.actionId]);
    h.wrapped.failNext('write_failed', 'succeeded');
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: pending.actionId, ok: true });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    await tick();
    expect(h.finished).toEqual([]);
    expect(h.real.entries().some((entry) => entry.kind === 'succeeded')).toBe(false);

    h.wrapped.allow();
    h.dispatcher.flush();
    await tick();
    expect(h.real.entries().some((entry) => entry.kind === 'succeeded')).toBe(true);
    expect(h.finished).toEqual([pending.actionId]);
  });

  it('keeps unsaved entries in order', async () => {
    const h = harness();
    const first = h.request();
    const second = h.request();
    h.wrapped.failNext('write_failed');
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: first.actionId, ok: true });
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: second.actionId, ok: false, code: 'error' });
    await first.outcome;
    await second.outcome;
    h.wrapped.allow();
    h.dispatcher.flush();
    const outcomes = h.real.entries().filter((entry) => entry.kind === 'succeeded' || entry.kind === 'failed');
    expect(outcomes.map((entry) => entry.actionId)).toEqual([first.actionId, second.actionId]);
  });

  it('writes at most 200 waiting entries per flush, and refuses while any remain', async () => {
    const h = harness();
    const pending = [];
    for (let i = 0; i < 201; i += 1) pending.push(h.request());
    h.wrapped.failNext('write_failed');
    for (const item of pending) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: item.actionId, ok: true });
      await item.outcome;
    }
    h.wrapped.allow();
    const manyBefore = h.wrapped.manyCalls.length;
    const blocked = h.request();
    await expect(blocked.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'log_unavailable' });
    expect(h.real.entries().filter((entry) => entry.kind === 'succeeded')).toHaveLength(200);
    expect(h.wrapped.manyCalls.length).toBeGreaterThan(manyBefore);
    expect(h.wrapped.manyCalls.at(-1)).toHaveLength(200);
    h.dispatcher.flush();
    expect(h.real.entries().filter((entry) => entry.kind === 'succeeded')).toHaveLength(201);
  });

  it('drops an invalid waiting entry, reports it, and saves the rest of the batch', async () => {
    const h = harness();
    const pending = [];
    for (let i = 0; i < 3; i += 1) pending.push(h.request());
    h.wrapped.failNext('write_failed');
    for (const item of pending) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: item.actionId, ok: true });
      await item.outcome;
    }
    h.wrapped.failNext('invalid', 'succeeded', 1);
    const errorsBefore = h.errors.length;
    h.dispatcher.flush();
    expect(h.errors.length).toBeGreaterThan(errorsBefore);
    const saved = h.real.entries().filter((entry) => entry.kind === 'succeeded').map((entry) => entry.actionId);
    expect(saved).toEqual([pending[0]!.actionId, pending[2]!.actionId]);
    expect(h.wrapped.manyCalls.some((batch) => batch.length === 3)).toBe(true);
  });

  it('queues a failed batch in order', async () => {
    const h = harness();
    const pending = [];
    for (let i = 0; i < 3; i += 1) pending.push(h.request());
    h.wrapped.failNext('write_failed');
    for (const item of pending) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: item.actionId, ok: true });
      await item.outcome;
    }
    h.dispatcher.flush();
    expect(h.real.entries().filter((entry) => entry.kind === 'succeeded')).toHaveLength(0);
    expect(h.wrapped.manyCalls.some((batch) => batch.length === 3)).toBe(true);
    h.wrapped.allow();
    h.dispatcher.flush();
    const saved = h.real.entries().filter((entry) => entry.kind === 'succeeded').map((entry) => entry.actionId);
    expect(saved).toEqual(pending.map((item) => item.actionId));
  });

  it('keeps at most 1000 unsaved entries, reports the overflow, and writes the dropped count later', async () => {
    const h = harness({ memoryLog: true });
    const pending = [];
    for (let i = 0; i < 1001; i += 1) pending.push(h.request());
    h.wrapped.failNext('write_failed');
    for (const item of pending) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: item.actionId, ok: true });
      await expect(item.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    }
    expect(h.errors.length).toBeGreaterThan(0);
    h.wrapped.allow();
    for (let i = 0; i < 60; i += 1) h.dispatcher.flush();
    expect(h.real.entries().filter((entry) => entry.kind === 'succeeded')).toHaveLength(1000);
    const dropped = h.real.entries().find((entry) => entry.kind === 'log_dropped');
    expect(dropped?.detail).toMatch(/1/);
  });

  it('treats an invalid sent entry as internal_error and does not block later requests', async () => {
    const h = harness();
    h.wrapped.failNext('invalid', 'sent');
    const bad = h.request();
    await expect(bad.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'internal_error' });
    expect(h.sent).toEqual([]);
    expect(h.errors.length).toBeGreaterThan(0);
    h.wrapped.allow();
    const next = h.request();
    expect(h.sent).toEqual([next.actionId]);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: next.actionId, ok: true });
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('reports an invalid outcome write and carries on', async () => {
    const h = harness();
    const pending = h.request();
    h.wrapped.failNext('invalid', 'succeeded');
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: pending.actionId, ok: true });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(h.errors.length).toBeGreaterThan(0);
    h.wrapped.allow();
    const next = h.request();
    expect(h.sent).toContain(next.actionId);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: next.actionId, ok: true });
    await next.outcome;
  });

  it('shortens details to 500 characters so a long result cannot make an invalid entry', async () => {
    const h = harness();
    const pending = h.request();
    h.dispatcher.onResult('sim-1', {
      t: 'result',
      actionId: pending.actionId,
      ok: false,
      code: 'error',
      detail: 'n'.repeat(500),
    });
    const outcome = await pending.outcome;
    expect(outcome.detail?.length).toBeLessThanOrEqual(500);
    const stored = h.real.entries().find((entry) => entry.kind === 'failed');
    expect(stored?.detail?.length).toBeLessThanOrEqual(500);
    expect(stored?.detail?.startsWith('error')).toBe(true);
  });

  it('does not store log_unavailable refusals one by one', async () => {
    const h = harness();
    h.wrapped.failNext('write_failed');
    await h.request().outcome;
    await h.request().outcome;
    await h.request().outcome;
    await h.request().outcome;
    expect(kinds(h.real.entries()).filter((kind) => kind === 'refused' || kind === 'log_unavailable')).toEqual([]);
  });
});
