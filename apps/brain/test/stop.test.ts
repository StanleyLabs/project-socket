import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrainToBody, Capability } from 'protocol';
import { createRuns } from '../src/actions/runs.ts';
import { createBrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import type { BrainEventMap } from '../src/events/events.ts';
import { ActionLogError, type LogEntry, type NewLogEntry } from '../src/log/action-log.ts';
import { loadPolicy } from '../src/policy/cedar.ts';
import {
  createDispatcher,
  type BodyLink,
  type BodyLookup,
  type Dispatcher,
  type RequestResult,
  type StopNotice,
} from '../src/actions/dispatcher.ts';

type Act = Extract<BrainToBody, { t: 'act' }>;

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));
const START = 1_800_000_000_000;
const STOP_LOG_LIMIT = 20;

const emptyParams = { type: 'object' as const, properties: {}, additionalProperties: false as const };

function capability(name: string, risk: Capability['risk'] = 'safe'): Capability {
  return { name, description: name, params: emptyParams, risk };
}

const ECHO = capability('sim.echo');
const WAIT = capability('sim.wait');

type FakeBody = BodyLookup & {
  bodyId: string;
  state: 'open' | 'stopping' | 'held';
  open: number;
  deadline: number | null;
};

let folders: DataFolder[] = [];
let buses: EventBus[] = [];
let temps: string[] = [];

afterEach(() => {
  for (const bus of buses) bus.close();
  buses = [];
  for (const folder of folders) folder.close();
  folders = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function memoryLog() {
  const stored: LogEntry[] = [];
  let seq = 0;
  let fail = false;
  return {
    stored,
    failNext() {
      fail = true;
    },
    allow() {
      fail = false;
    },
    append(entry: NewLogEntry) {
      if (fail) throw new ActionLogError('write_failed', 'forced write_failed');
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
      if (fail) throw new ActionLogError('write_failed', 'forced write_failed');
      return entries.map((entry) => {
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
      });
    },
    entries() {
      return stored;
    },
    manyCalls: [] as NewLogEntry[][],
  };
}

function harness(options?: { bodies?: FakeBody[]; onError?: (error: unknown) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'stop-'));
  temps.push(dir);
  let wall = START;
  let mono = 0;
  const clock = createBrainClock({ wallMs: () => wall, monoMs: () => mono });
  const folder = openDataFolder(dir);
  folders.push(folder);
  const log = memoryLog();
  const errors: unknown[] = [];
  const bus = createEventBus({
    onError: (error) => {
      errors.push(error);
    },
  });
  buses.push(bus);
  const runs = createRuns();
  const sent: Array<{ bodyId: string; message: Act }> = [];
  const stops: Array<{ bodyId: string; reason: string }> = [];
  const order: string[] = [];
  const bodies = new Map<string, FakeBody>();
  for (const body of options?.bodies ?? [
    {
      bodyId: 'sim-1',
      kind: 'sim',
      capabilities: [ECHO, WAIT],
      canTakeActions: true,
      state: 'open',
      open: 0,
      deadline: null,
    },
    {
      bodyId: 'sim-2',
      kind: 'sim',
      capabilities: [ECHO],
      canTakeActions: true,
      state: 'open',
      open: 0,
      deadline: null,
    },
  ]) {
    bodies.set(body.bodyId, { ...body, capabilities: [...body.capabilities] });
  }

  const applyStop = (body: FakeBody, reason: string) => {
    stops.push({ bodyId: body.bodyId, reason });
    order.push(`stop:${body.bodyId}`);
    if (body.state === 'held') return;
    if (body.state === 'stopping') {
      if (body.deadline !== null && clock.now() >= body.deadline) {
        body.state = 'held';
        body.canTakeActions = false;
      }
      return;
    }
    if (body.open > 0) {
      body.state = 'stopping';
      body.canTakeActions = false;
      body.deadline = clock.now() + 500;
    }
  };

  const link: BodyLink = {
    lookup(bodyId) {
      const body = bodies.get(bodyId);
      if (!body) return undefined;
      return { kind: body.kind, capabilities: body.capabilities, canTakeActions: body.canTakeActions };
    },
    sendAct(bodyId, message) {
      const body = bodies.get(bodyId);
      if (!body || !body.canTakeActions) return 'not_sent';
      sent.push({ bodyId, message });
      body.open += 1;
      return 'sent';
    },
    stopAll(reason) {
      const held: string[] = [];
      for (const body of bodies.values()) {
        const before = body.state;
        applyStop(body, reason);
        if (before !== 'held' && body.state === 'held') held.push(body.bodyId);
      }
      return held;
    },
    stopBody(bodyId, reason) {
      const body = bodies.get(bodyId);
      if (!body) return [];
      const before = body.state;
      applyStop(body, reason);
      return before !== 'held' && body.state === 'held' ? [body.bodyId] : [];
    },
  };

  const originalAppend = log.append.bind(log);
  log.append = (entry: NewLogEntry) => {
    order.push(`log:${entry.kind}`);
    return originalAppend(entry);
  };
  const originalAppendMany = log.appendMany.bind(log);
  log.appendMany = (entries: NewLogEntry[]) => {
    log.manyCalls.push(entries);
    for (const entry of entries) order.push(`log:${entry.kind}`);
    return originalAppendMany(entries);
  };

  const dispatcher = createDispatcher({
    clock,
    log,
    bus,
    runs,
    policy: loadPolicy(defaultPolicyPath),
    bodies: link,
    onError: options?.onError ?? ((error) => errors.push(error)),
  });
  const runId = runs.start();
  const stopEvents: BrainEventMap['stopRequested'][] = [];
  bus.subscribe('stopRequested', (event) => {
    stopEvents.push({ ...event });
  });

  return {
    clock,
    log,
    bus,
    runs,
    dispatcher,
    runId,
    sent,
    stops,
    order,
    bodies,
    errors,
    stopEvents,
    advance(ms: number) {
      mono += ms;
      wall += ms;
    },
    expiresAt() {
      return clock.now() + 60_000;
    },
    confirm(bodyId: string, actionId: string, result: { ok: boolean; code?: string } = { ok: true }) {
      const body = bodies.get(bodyId);
      dispatcher.onResult(bodyId, { t: 'result', actionId, ...result });
      if (!body) return;
      body.open = Math.max(0, body.open - 1);
      if (body.state === 'stopping' && body.open === 0 && (body.deadline === null || clock.now() < body.deadline)) {
        body.state = 'open';
        body.canTakeActions = true;
        body.deadline = null;
      }
    },
    hold(bodyId: string) {
      const body = bodies.get(bodyId);
      if (!body) return;
      body.state = 'held';
      body.canTakeActions = false;
      dispatcher.onHeld(bodyId);
    },
  };
}

function request(
  h: ReturnType<typeof harness>,
  extra: Partial<{ runId: string; bodyId: string; capability: string; args: unknown; expiresAt: number }> = {},
): RequestResult {
  return h.dispatcher.request(
    extra.runId ?? h.runId,
    extra.bodyId ?? 'sim-1',
    extra.capability ?? 'sim.echo',
    extra.args ?? {},
    extra.expiresAt ?? h.expiresAt(),
  );
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('dispatcher stop', () => {
  it('stops one running action and two waiting ones', async () => {
    const h = harness();
    const first = request(h, { capability: 'sim.wait' });
    const second = request(h);
    const third = request(h);
    expect(h.sent).toHaveLength(3);
    h.dispatcher.stop({ source: 'brain' });
    expect(h.stops.map((item) => item.bodyId).sort()).toEqual(['sim-1', 'sim-2']);
    expect(h.runs.isActive(h.runId)).toBe(false);
    h.confirm('sim-1', first.actionId, { ok: false, code: 'stopped' });
    h.confirm('sim-1', second.actionId, { ok: false, code: 'stopped' });
    h.confirm('sim-1', third.actionId, { ok: false, code: 'stopped' });
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    await expect(second.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    await expect(third.outcome).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it('lets a result that races stop win if it is already finished', async () => {
    const h = harness();
    const pending = request(h);
    h.confirm('sim-1', pending.actionId, { ok: true });
    h.dispatcher.stop({ source: 'key', requestedBy: 'sim-1' });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('lets stop win if the result has not arrived yet', async () => {
    const h = harness();
    const pending = request(h);
    h.dispatcher.stop({ source: 'brain' });
    h.confirm('sim-1', pending.actionId, { ok: false, code: 'stopped' });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it('refuses the next step of a stopped run even after the body resumes, and a new run works', async () => {
    const h = harness();
    const pending = request(h);
    h.dispatcher.stop({ source: 'brain' });
    h.confirm('sim-1', pending.actionId, { ok: false, code: 'stopped' });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    expect(h.bodies.get('sim-1')?.canTakeActions).toBe(true);
    await expect(request(h).outcome).resolves.toMatchObject({ outcome: 'refused', code: 'run_ended' });
    const nextRun = h.runs.start();
    const next = request(h, { runId: nextRun });
    h.confirm('sim-1', next.actionId);
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('still stops every body when every log write fails', () => {
    const h = harness();
    request(h);
    h.log.failNext();
    expect(() => h.dispatcher.stop({ source: 'brain' })).not.toThrow();
    expect(h.stops.map((item) => item.bodyId).sort()).toEqual(['sim-1', 'sim-2']);
    expect(h.runs.isActive(h.runId)).toBe(false);
  });

  it('never flushes old log entries before bodies are told to stop', () => {
    const h = harness();
    h.log.failNext();
    request(h);
    h.log.allow();
    h.order.length = 0;
    h.dispatcher.stop({ source: 'brain' });
    const firstStop = h.order.findIndex((item) => item.startsWith('stop:'));
    const firstLog = h.order.findIndex((item) => item.startsWith('log:'));
    expect(firstStop).toBeGreaterThanOrEqual(0);
    expect(h.order.filter((item) => item.startsWith('stop:'))).toHaveLength(2);
    if (firstLog >= 0) expect(firstStop).toBeLessThan(firstLog);
    expect(h.order.slice(0, 2).every((item) => item.startsWith('stop:'))).toBe(true);
  });

  it('never throws, even if onError throws', () => {
    const h = harness({
      onError: () => {
        throw new Error('onError failed');
      },
    });
    request(h);
    expect(() => h.dispatcher.stop({ source: 'brain' })).not.toThrow();
    expect(h.stops).toHaveLength(2);
  });

  it('logs at most 20 stops a minute, then a skipped count, and still carries every stop out', () => {
    const h = harness();
    for (let i = 0; i < STOP_LOG_LIMIT + 3; i += 1) {
      h.dispatcher.stop({ source: 'key', requestedBy: 'sim-1' });
    }
    expect(h.stops).toHaveLength((STOP_LOG_LIMIT + 3) * 2);
    expect(h.log.entries().filter((entry) => entry.kind === 'stop_requested')).toHaveLength(STOP_LOG_LIMIT);
    h.advance(60_000);
    h.dispatcher.stop({ source: 'key', requestedBy: 'sim-1' });
    const last = [...h.log.entries()].reverse().find((entry) => entry.kind === 'stop_requested');
    expect(last?.detail).toMatch(/skipped=3/);
  });

  it('sends a second stop during stopping and a stop while held', () => {
    const h = harness();
    request(h);
    h.dispatcher.stop({ source: 'brain' });
    expect(h.bodies.get('sim-1')?.state).toBe('stopping');
    h.dispatcher.stop({ source: 'brain' });
    expect(h.stops.filter((item) => item.bodyId === 'sim-1')).toHaveLength(2);
    expect(h.bodies.get('sim-1')?.state).toBe('stopping');
    h.hold('sim-1');
    h.dispatcher.stop({ source: 'brain' });
    expect(h.stops.filter((item) => item.bodyId === 'sim-1')).toHaveLength(3);
    expect(h.bodies.get('sim-1')?.state).toBe('held');
    expect(h.bodies.get('sim-1')?.canTakeActions).toBe(false);
  });

  it('records a damaged user_stop as source unknown', async () => {
    const h = harness();
    h.dispatcher.stop({ source: 'unknown', requestedBy: 'sim-1', damaged: true });
    await tick();
    const entry = h.log.entries().find((item) => item.kind === 'stop_requested');
    expect(entry?.detail).toMatch(/source=unknown/);
    expect(entry?.detail).toMatch(/damaged=true/);
    expect(entry?.bodyId).toBe('sim-1');
    expect(h.stopEvents[0]).toMatchObject({ source: 'unknown', requestedBy: 'sim-1' });
  });

  it('tells every body to stop before any log write when a second stop holds the first body', () => {
    const h = harness({
      bodies: [
        {
          bodyId: 'sim-1',
          kind: 'sim',
          capabilities: [ECHO],
          canTakeActions: true,
          state: 'open',
          open: 0,
          deadline: null,
        },
        {
          bodyId: 'sim-2',
          kind: 'sim',
          capabilities: [ECHO],
          canTakeActions: true,
          state: 'open',
          open: 0,
          deadline: null,
        },
        {
          bodyId: 'sim-3',
          kind: 'sim',
          capabilities: [ECHO],
          canTakeActions: true,
          state: 'open',
          open: 0,
          deadline: null,
        },
      ],
    });
    request(h, { bodyId: 'sim-1' });
    request(h, { bodyId: 'sim-2' });
    request(h, { bodyId: 'sim-3' });
    h.dispatcher.stop({ source: 'brain' });
    h.advance(500);
    h.order.length = 0;
    h.dispatcher.stop({ source: 'brain' });
    const firstLog = h.order.findIndex((item) => item.startsWith('log:'));
    expect(h.order.filter((item) => item.startsWith('stop:'))).toEqual(['stop:sim-1', 'stop:sim-2', 'stop:sim-3']);
    expect(firstLog).toBeGreaterThanOrEqual(3);
    expect(h.order.slice(0, firstLog).every((item) => item.startsWith('stop:'))).toBe(true);
    expect(h.bodies.get('sim-1')?.state).toBe('held');
  });

  it('lets a brain-initiated stop end every run and stop every body', () => {
    const h = harness();
    const other = h.runs.start();
    request(h);
    h.dispatcher.request(other, 'sim-2', 'sim.echo', {}, h.expiresAt());
    h.dispatcher.stop();
    expect(h.runs.isActive(h.runId)).toBe(false);
    expect(h.runs.isActive(other)).toBe(false);
    expect(h.stops.map((item) => item.bodyId).sort()).toEqual(['sim-1', 'sim-2']);
    expect(h.log.entries().some((entry) => entry.kind === 'stop_requested' && entry.detail?.includes('source=brain'))).toBe(
      true,
    );
  });

  it('resolves 100 held actions as unknown at once and saves every unknown log in one batch', async () => {
    const h = harness();
    const pending = Array.from({ length: 100 }, () => request(h));
    expect(h.sent).toHaveLength(100);
    h.dispatcher.stop({ source: 'brain' });
    const writesBefore = h.log.entries().length;
    const manyBefore = h.log.manyCalls.length;
    h.hold('sim-1');
    const unknownWrites = h.log.entries().slice(writesBefore).filter((entry) => entry.kind === 'unknown');
    expect(unknownWrites).toHaveLength(100);
    expect(h.log.manyCalls.length).toBe(manyBefore + 1);
    expect(h.log.manyCalls.at(-1)?.filter((entry) => entry.kind === 'unknown')).toHaveLength(100);
    for (const item of pending) {
      await expect(item.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    }
    expect(h.log.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(100);
  });
});

describe('stop types stay usable', () => {
  it('accepts a StopNotice and a Dispatcher with stop and onHeld', () => {
    const notice: StopNotice = { source: 'voice', requestedBy: 'sim-1', damaged: false };
    const h = harness();
    const dispatcher: Dispatcher = h.dispatcher;
    dispatcher.stop(notice);
    dispatcher.onHeld('sim-1');
    expect(h.stops.length).toBeGreaterThan(0);
  });
});
