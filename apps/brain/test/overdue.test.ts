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
  type RequestResult,
} from '../src/actions/dispatcher.ts';

type Act = Extract<BrainToBody, { t: 'act' }>;

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));
const START = 1_800_000_000_000;
const OVERDUE_GRACE_MS = 1000;
const STOP_WAIT_MS = 500;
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
  const manyCalls: NewLogEntry[][] = [];
  return {
    stored,
    manyCalls,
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
      return entries.map((entry) => this.append(entry));
    },
    entries() {
      return stored;
    },
  };
}

function harness(options?: { bodies?: FakeBody[]; onError?: (error: unknown) => void; throwOnStopBody?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'overdue-'));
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
      body.deadline = clock.now() + STOP_WAIT_MS;
    }
  };

  const originalEndOnBody = runs.endOnBody.bind(runs);
  runs.endOnBody = (bodyId: string) => {
    order.push(`end:${bodyId}`);
    return originalEndOnBody(bodyId);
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
      if (options?.throwOnStopBody) throw new Error(`stopBody failed for ${bodyId}`);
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
  log.appendMany = (entries: NewLogEntry[]) => {
    log.manyCalls.push(entries);
    if (entries.length === 0) return [];
    return entries.map((entry) => log.append(entry));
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
    expiresAt(ahead = 60_000) {
      return clock.now() + ahead;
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

describe('overdue results', () => {
  it('is not overdue 1 ms before expiry plus 1 second', async () => {
    const h = harness();
    const expiresAt = h.expiresAt(100);
    const pending = request(h, { expiresAt });
    h.advance(100 + OVERDUE_GRACE_MS - 1);
    h.dispatcher.checkOverdue();
    let settled = false;
    void pending.outcome.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    expect(h.stops).toEqual([]);
    expect(h.runs.isActive(h.runId)).toBe(true);
    h.confirm('sim-1', pending.actionId);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('is overdue exactly 1 second after expiry', async () => {
    const h = harness();
    const expiresAt = h.expiresAt(100);
    const pending = request(h, { expiresAt });
    h.advance(100 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    expect(h.stops.map((item) => item.bodyId)).toEqual(['sim-1']);
    expect(h.bodies.get('sim-1')?.state).toBe('stopping');
    expect(h.runs.isActive(h.runId)).toBe(false);
  });

  it('stops only its own body and ends only the runs on it', async () => {
    const h = harness();
    const otherRun = h.runs.start();
    const overdue = request(h, { expiresAt: h.expiresAt(50) });
    const other = h.dispatcher.request(otherRun, 'sim-2', 'sim.echo', {}, h.expiresAt(60_000));
    h.advance(50 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    await expect(overdue.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    expect(h.stops.map((item) => item.bodyId)).toEqual(['sim-1']);
    expect(h.runs.isActive(h.runId)).toBe(false);
    expect(h.runs.isActive(otherRun)).toBe(true);
    expect(h.bodies.get('sim-2')?.canTakeActions).toBe(true);
    h.confirm('sim-2', other.actionId);
    await expect(other.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('does not treat a stopping action as overdue', async () => {
    const h = harness();
    const pending = request(h, { expiresAt: h.expiresAt(20) });
    h.dispatcher.stop({ source: 'brain' });
    expect(h.bodies.get('sim-1')?.state).toBe('stopping');
    h.advance(20 + OVERDUE_GRACE_MS);
    const stopsBefore = h.stops.length;
    h.dispatcher.checkOverdue();
    let settled = false;
    void pending.outcome.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    expect(h.stops.length).toBe(stopsBefore);
    h.confirm('sim-1', pending.actionId, { ok: false, code: 'stopped' });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it('lets a late result confirm without changing the unknown outcome', async () => {
    const h = harness();
    const pending = request(h, { expiresAt: h.expiresAt(10) });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    h.confirm('sim-1', pending.actionId, { ok: true });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    expect(h.log.entries().some((entry) => entry.kind === 'late_result' && entry.actionId === pending.actionId)).toBe(true);
    expect(h.runs.counts().openActions).toBe(0);
  });

  it('lets the body take actions again after a late result within 500 ms', async () => {
    const h = harness();
    const pending = request(h, { expiresAt: h.expiresAt(10) });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    expect(h.bodies.get('sim-1')?.canTakeActions).toBe(false);
    h.advance(STOP_WAIT_MS - 1);
    h.confirm('sim-1', pending.actionId, { ok: false, code: 'stopped' });
    expect(h.bodies.get('sim-1')?.canTakeActions).toBe(true);
    const nextRun = h.runs.start();
    const next = request(h, { runId: nextRun });
    expect(h.sent.at(-1)?.message.actionId).toBe(next.actionId);
    h.confirm('sim-1', next.actionId);
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('stops a body once when several of its actions are overdue', async () => {
    const h = harness();
    const expiresAt = h.expiresAt(10);
    const first = request(h, { expiresAt });
    const second = request(h, { expiresAt });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    await expect(second.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    expect(h.stops.filter((item) => item.bodyId === 'sim-1')).toHaveLength(1);
  });

  it('moves that body\'s other sent actions to stopping', async () => {
    const h = harness();
    const overdue = request(h, { expiresAt: h.expiresAt(10) });
    const later = request(h, { expiresAt: h.expiresAt(60_000) });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    await expect(overdue.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    let settled = false;
    void later.outcome.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    h.confirm('sim-1', later.actionId, { ok: false, code: 'stopped' });
    await expect(later.outcome).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it('handles every overdue body before writing any log entry', () => {
    const h = harness();
    request(h, { bodyId: 'sim-1', expiresAt: h.expiresAt(10) });
    request(h, { bodyId: 'sim-2', expiresAt: h.expiresAt(10) });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.order.length = 0;
    h.dispatcher.checkOverdue();
    const firstLog = h.order.findIndex((item) => item.startsWith('log:'));
    expect(h.order.filter((item) => item.startsWith('end:') || item.startsWith('stop:'))).toEqual([
      'end:sim-1',
      'stop:sim-1',
      'end:sim-2',
      'stop:sim-2',
    ]);
    expect(firstLog).toBeGreaterThanOrEqual(4);
    expect(h.order.slice(0, firstLog).every((item) => item.startsWith('end:') || item.startsWith('stop:'))).toBe(true);
  });

  it('ends, stops, then writes the log and publishes stopRequested with stoppedBodyId', async () => {
    const h = harness();
    request(h, { expiresAt: h.expiresAt(10) });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.order.length = 0;
    h.dispatcher.checkOverdue();
    for (let i = 0; i < 5 && h.stopEvents.length === 0; i += 1) await tick();
    expect(h.order.indexOf('end:sim-1')).toBeLessThan(h.order.indexOf('stop:sim-1'));
    expect(h.order.indexOf('stop:sim-1')).toBeLessThan(h.order.findIndex((item) => item.startsWith('log:')));
    const stopLog = h.log.entries().find((entry) => entry.kind === 'stop_requested');
    expect(stopLog?.detail).toMatch(/source=brain/);
    expect(h.stopEvents[0]).toMatchObject({ source: 'brain', stoppedBodyId: 'sim-1' });
  });

  it('shares the 20 stop logs a minute, but still carries the overdue stop out', () => {
    const h = harness();
    for (let i = 0; i < STOP_LOG_LIMIT; i += 1) {
      h.dispatcher.stop({ source: 'key', requestedBy: 'sim-1' });
    }
    const pending = request(h, { expiresAt: h.expiresAt(10) });
    h.advance(10 + OVERDUE_GRACE_MS);
    h.dispatcher.checkOverdue();
    expect(h.stops.some((item) => item.bodyId === 'sim-1')).toBe(true);
    expect(h.log.entries().filter((entry) => entry.kind === 'stop_requested')).toHaveLength(STOP_LOG_LIMIT);
    return pending.outcome;
  });

  it('saves every unknown ending from one check in a single batch', async () => {
    const h = harness();
    const expiresAt = h.expiresAt(10);
    const pending = Array.from({ length: 25 }, () => request(h, { expiresAt }));
    h.advance(10 + OVERDUE_GRACE_MS);
    const manyBefore = h.log.manyCalls.length;
    h.dispatcher.checkOverdue();
    expect(h.log.manyCalls.length).toBe(manyBefore + 1);
    expect(h.log.manyCalls.at(-1)?.filter((entry) => entry.kind === 'unknown')).toHaveLength(25);
    expect(h.log.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(25);
    for (const item of pending) {
      await expect(item.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    }
  });

  it('queues the batch only if that write fails, and still resolves every promise', async () => {
    const h = harness();
    const expiresAt = h.expiresAt(10);
    const pending = Array.from({ length: 3 }, () => request(h, { expiresAt }));
    h.advance(10 + OVERDUE_GRACE_MS);
    h.log.failNext();
    expect(() => h.dispatcher.checkOverdue()).not.toThrow();
    for (const item of pending) {
      await expect(item.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'overdue' });
    }
    expect(h.log.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(0);
    h.log.allow();
    h.dispatcher.flush();
    expect(h.log.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(3);
  });

  it('never throws, even if stopBody or onError throws', () => {
    const h = harness({
      throwOnStopBody: true,
      onError: () => {
        throw new Error('onError failed');
      },
    });
    request(h, { expiresAt: h.expiresAt(10) });
    h.advance(10 + OVERDUE_GRACE_MS);
    expect(() => h.dispatcher.checkOverdue()).not.toThrow();
  });
});
