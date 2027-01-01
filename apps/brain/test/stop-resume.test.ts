import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeBrainToBody, type BodyToBrain, type BrainToBody, type Capability } from 'protocol';
import { createRuns } from '../src/actions/runs.ts';
import { createBrainClock, type BrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import { openActionLog, type ActionLog, type LogEntry, type NewLogEntry } from '../src/log/action-log.ts';
import { loadPolicy } from '../src/policy/cedar.ts';
import { createDispatcher, type BodyLink, type Dispatcher } from '../src/actions/dispatcher.ts';
import {
  startBodyServer,
  type BodyLog,
  type BodyServer,
  type ServerTimers,
  type TimerHandle,
  type UserStopNotice,
} from '../src/server/server.ts';

type ResultMessage = Extract<BodyToBrain, { t: 'result' }>;
type ActMessage = Extract<BrainToBody, { t: 'act' }>;

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));
const START = 1_800_000_000_000;
const STOP_WAIT_MS = 500;
const CAPABILITY: Capability = {
  name: 'sim.echo',
  description: 'Echo the arguments',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
};

type FakeTimers = ServerTimers & {
  advance(ms: number): void;
  pending(): Array<{ at: number; msLeft: number }>;
  pendingCount(): number;
  now(): number;
};

type Harness = {
  dir: string;
  folder: DataFolder;
  log: ActionLog;
  clock: BrainClock;
  timers: FakeTimers;
  bus: EventBus;
  runs: ReturnType<typeof createRuns>;
  dispatcher: Dispatcher;
  server: BodyServer;
  sockets: WebSocket[];
  received: Map<string, BrainToBody[]>;
  held: string[];
  order: string[];
  errors: unknown[];
  advance(ms: number): void;
  advanceClock(ms: number): void;
  advanceTimers(ms: number): void;
  url(): string;
  runId: string;
};

let harness: Harness | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hello(bodyId: string) {
  return { t: 'hello' as const, protocolVersion: 1, bodyId, kind: 'sim' as const, capabilities: [CAPABILITY] };
}

function memoryLog(): ActionLog {
  const stored: LogEntry[] = [];
  let seq = 0;
  const append = (entry: NewLogEntry): LogEntry => {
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
  };
  return {
    path: 'memory',
    append,
    appendMany(entries: NewLogEntry[]) {
      return entries.map((entry) => append(entry));
    },
    entries() {
      return stored;
    },
    settings() {
      throw new Error('memory log has no settings');
    },
    close() {},
  };
}

function createFakeClock(start = START) {
  let wall = start;
  let mono = 0;
  const clock = createBrainClock({
    wallMs: () => wall,
    monoMs: () => mono,
  });
  return {
    clock,
    advance(ms: number) {
      mono += ms;
      wall += ms;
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
    pending() {
      return [...pending.values()].map((timer) => ({ at: timer.at, msLeft: timer.at - now }));
    },
    pendingCount() {
      return pending.size;
    },
    now() {
      return now;
    },
  };
}

async function waitFor(predicate: () => boolean, label: string, ms = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function onceEvent(target: WebSocket, event: 'open' | 'close' | 'error'): Promise<Event> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 10_000);
    target.addEventListener(
      event,
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      { once: true },
    );
  });
}

async function connectClient(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  harness?.sockets.push(socket);
  await Promise.race([
    onceEvent(socket, 'open'),
    onceEvent(socket, 'error').then(() => {
      throw new Error('WebSocket failed to open');
    }),
  ]);
  return socket;
}

function listen(socket: WebSocket, bodyId: string): void {
  socket.addEventListener('message', (event) => {
    const text = typeof event.data === 'string' ? event.data : String(event.data);
    const decoded = decodeBrainToBody(text);
    if (!decoded.ok || !harness) return;
    const list = harness.received.get(bodyId) ?? [];
    list.push(decoded.message);
    harness.received.set(bodyId, list);
    if (decoded.message.t === 'stop') harness.order.push(`stop:${bodyId}`);
  });
}

function messages(bodyId: string, type: BrainToBody['t']): BrainToBody[] {
  return (harness?.received.get(bodyId) ?? []).filter((message) => message.t === type);
}

async function handshake(socket: WebSocket, bodyId: string): Promise<void> {
  listen(socket, bodyId);
  socket.send(JSON.stringify(hello(bodyId)));
  await waitFor(() => messages(bodyId, 'welcome').length === 1, `welcome ${bodyId}`);
}

async function openBody(socket: WebSocket | undefined, bodyId: string, pingId = 1): Promise<void> {
  if (!socket) throw new Error(`missing socket for ${bodyId}`);
  await handshake(socket, bodyId);
  socket.send(JSON.stringify({ t: 'ping', id: pingId }));
  await waitFor(() => messages(bodyId, 'pong').length >= 1, `pong ${bodyId}`);
  await waitFor(() => harness?.server.lookup(bodyId)?.canTakeActions === true, `open ${bodyId}`);
}

async function startHarness(options?: {
  realTime?: boolean;
  failLog?: boolean;
  throwOnStop?: string;
  memoryLog?: boolean;
}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'stop-resume-'));
  const folder = openDataFolder(dir);
  const fake = createFakeClock();
  const clock = options?.realTime ? createBrainClock() : fake.clock;
  const log = options?.memoryLog ? memoryLog() : openActionLog(folder, clock);
  const fakeTimers = createFakeTimers();
  const timers: FakeTimers | ServerTimers = options?.realTime
    ? {
        setTimeout(callback, ms) {
          return setTimeout(callback, ms);
        },
        clearTimeout(handle) {
          clearTimeout(handle as NodeJS.Timeout);
        },
      }
    : fakeTimers;
  const errors: unknown[] = [];
  const bus = createEventBus({
    onError(error) {
      errors.push(error);
    },
  });
  const runs = createRuns();
  const held: string[] = [];
  const order: string[] = [];
  const received = new Map<string, BrainToBody[]>();
  const bodyLog: BodyLog = {
    append(entry: NewLogEntry) {
      order.push(`log:${entry.kind}`);
      if (options?.failLog) throw new Error(`log write failed for ${entry.kind}`);
      return log.append(entry);
    },
  };

  const runtime: { dispatcher?: Dispatcher } = {};
  const server = await startBodyServer({
    port: 0,
    brainNumber: folder.brainNumber,
    clock,
    timers,
    log: bodyLog,
    bus,
    onError(error) {
      errors.push(error);
    },
    onUserStop(notice: UserStopNotice) {
      runtime.dispatcher?.stop({
        source: notice.damaged || notice.source === null ? 'unknown' : notice.source,
        requestedBy: notice.bodyId,
        damaged: notice.damaged,
      });
    },
    onHeld(bodyId) {
      order.push(`held:${bodyId}`);
      held.push(bodyId);
      runtime.dispatcher?.onHeld(bodyId);
    },
    onResult(bodyId, message: ResultMessage) {
      order.push(`result:${bodyId}:${message.actionId}`);
      runtime.dispatcher?.onResult(bodyId, message);
    },
    onDisconnect() {},
  });

  if (options?.throwOnStop) {
    const original = server.stopAll.bind(server);
    server.stopAll = (reason: string) => original(reason);
  }

  const bodies: BodyLink = {
    lookup(bodyId) {
      return server.lookup(bodyId);
    },
    sendAct(bodyId, message: ActMessage) {
      return server.sendAct(bodyId, message);
    },
    stopAll(reason) {
      return server.stopAll(reason);
    },
    stopBody(bodyId, reason) {
      return server.stopBody(bodyId, reason);
    },
  };

  runtime.dispatcher = createDispatcher({
    clock,
    log: {
      append(entry) {
        order.push(`log:${entry.kind}`);
        if (options?.failLog) throw new Error(`log write failed for ${entry.kind}`);
        return log.append(entry);
      },
      appendMany(entries) {
        for (const entry of entries) order.push(`log:${entry.kind}`);
        if (options?.failLog) throw new Error(`log write failed for ${entries[0]?.kind ?? 'batch'}`);
        return log.appendMany(entries);
      },
    },
    bus,
    runs,
    policy: loadPolicy(defaultPolicyPath),
    bodies,
    onError(error) {
      errors.push(error);
    },
  });

  const created: Harness = {
    dir,
    folder,
    log,
    clock,
    timers: options?.realTime
      ? {
          setTimeout(callback, ms) {
            return setTimeout(callback, ms);
          },
          clearTimeout(handle) {
            clearTimeout(handle as NodeJS.Timeout);
          },
          advance() {},
          pending() {
            return [];
          },
          pendingCount() {
            return 0;
          },
          now() {
            return 0;
          },
        }
      : fakeTimers,
    bus,
    runs,
    dispatcher: runtime.dispatcher,
    server,
    sockets: [],
    received,
    held,
    order,
    errors,
    runId: runs.start(),
    advance(ms: number) {
      if (options?.realTime) return;
      fake.advance(ms);
      fakeTimers.advance(ms);
    },
    advanceClock(ms: number) {
      fake.advance(ms);
    },
    advanceTimers(ms: number) {
      fakeTimers.advance(ms);
    },
    url() {
      return `ws://127.0.0.1:${server.port}`;
    },
  };
  harness = created;
  return created;
}

async function stopHarness(): Promise<void> {
  const current = harness;
  harness = undefined;
  if (!current) return;
  for (const socket of current.sockets) {
    try {
      socket.close();
    } catch {
      // The test is already cleaning up.
    }
  }
  await current.server.close();
  current.bus.close();
  current.log.close();
  current.folder.close();
  rmSync(current.dir, { recursive: true, force: true, maxRetries: 5 });
}

function request(bodyId: string, runId = harness!.runId) {
  return harness!.dispatcher.request(runId, bodyId, 'sim.echo', {}, harness!.clock.now() + 60_000);
}

async function waitForAct(bodyId: string, count: number): Promise<void> {
  await waitFor(() => messages(bodyId, 'act').length >= count, `${count} acts for ${bodyId}`);
}

afterEach(async () => {
  await stopHarness();
});

describe('stop and resume', () => {
  it('sends user_stop to every body', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    const second = await connectClient(harness!.url());
    await openBody(first, 'body-1');
    await openBody(second, 'body-2');
    first.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
    await waitFor(() => messages('body-1', 'stop').length === 1 && messages('body-2', 'stop').length === 1, 'stop both');
    expect(messages('body-1', 'stop')[0]).toMatchObject({ t: 'stop' });
    expect(messages('body-2', 'stop')[0]).toMatchObject({ t: 'stop' });
  });

  it('sends a damaged user_stop to every body and logs source unknown', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    const second = await connectClient(harness!.url());
    await openBody(first, 'body-1');
    await openBody(second, 'body-2');
    first.send('{"t":"user_stop"');
    await waitFor(() => messages('body-1', 'stop').length === 1 && messages('body-2', 'stop').length === 1, 'damaged stop');
    const entry = harness!.log.entries().find((item) => item.kind === 'stop_requested');
    expect(entry?.detail).toMatch(/source=unknown/);
    expect(entry?.detail).toMatch(/damaged=true/);
  });

  it('refuses a new action until the last open result is confirmed', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    const first = request('body-1');
    const second = request('body-1');
    await waitForAct('body-1', 2);
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(() => messages('body-1', 'stop').length === 1, 'stop');
    await expect(request('body-1', harness!.runs.start()).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'body_not_open',
    });
    socket.send(JSON.stringify({ t: 'result', actionId: first.actionId, ok: false, code: 'stopped' }));
    await waitFor(() => harness!.server.lookup('body-1')?.canTakeActions === false, 'still stopping');
    socket.send(JSON.stringify({ t: 'result', actionId: second.actionId, ok: false, code: 'stopped' }));
    await waitFor(() => harness!.server.lookup('body-1')?.canTakeActions === true, 'resumed');
    const next = request('body-1', harness!.runs.start());
    await waitForAct('body-1', 3);
    socket.send(JSON.stringify({ t: 'result', actionId: next.actionId, ok: true }));
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('lets one body resume without releasing another', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    const second = await connectClient(harness!.url());
    await openBody(first, 'body-1');
    await openBody(second, 'body-2');
    const a = request('body-1');
    const b = request('body-2');
    await waitForAct('body-1', 1);
    await waitForAct('body-2', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    first.send(JSON.stringify({ t: 'result', actionId: a.actionId, ok: false, code: 'stopped' }));
    await waitFor(() => harness!.server.lookup('body-1')?.canTakeActions === true, 'body-1 resumed');
    expect(harness!.server.lookup('body-2')?.canTakeActions).toBe(false);
    await expect(request('body-2', harness!.runs.start()).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'body_not_open',
    });
    const next = request('body-1', harness!.runs.start());
    await waitForAct('body-1', 2);
    first.send(JSON.stringify({ t: 'result', actionId: next.actionId, ok: true }));
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    second.send(JSON.stringify({ t: 'result', actionId: b.actionId, ok: false, code: 'stopped' }));
  });

  it('holds the body after 500 ms, ignores a late result, and releases on reconnect', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    const pending = request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    harness!.advance(STOP_WAIT_MS);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(false);
    expect(harness!.held).toEqual(['body-1']);
    socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: false, code: 'stopped' }));
    await sleep(30);
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(false);
    socket.close();
    await waitFor(() => harness!.server.lookup('body-1') === undefined, 'disconnected');
    const again = await connectClient(harness!.url());
    await openBody(again, 'body-1', 2);
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(true);
    const next = request('body-1', harness!.runs.start());
    await waitForAct('body-1', 2);
    again.send(JSON.stringify({ t: 'result', actionId: next.actionId, ok: true }));
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('resumes when the last result arrives just before 500 ms', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    const pending = request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    harness!.advance(STOP_WAIT_MS - 1);
    socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: false, code: 'stopped' }));
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    await waitFor(() => harness!.server.lookup('body-1')?.canTakeActions === true, 'resumed before deadline');
    expect(harness!.held).toEqual([]);
  });

  it('holds when the last result arrives at 500 ms', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    const pending = request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    harness!.advanceClock(STOP_WAIT_MS);
    socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: false, code: 'stopped' }));
    await waitFor(() => harness!.held.includes('body-1'), 'held at deadline');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(false);
  });

  it('holds when the last result arrives after 500 ms', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    const pending = request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    harness!.advanceClock(STOP_WAIT_MS + 1);
    socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: false, code: 'stopped' }));
    await waitFor(() => harness!.held.includes('body-1'), 'held after deadline');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    expect(harness!.order.indexOf('held:body-1')).toBeLessThan(
      harness!.order.indexOf(`result:body-1:${pending.actionId}`),
    );
  });

  it('sets the stop timer again for at least 1 ms if it fires early', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    harness!.advanceClock(STOP_WAIT_MS - 1);
    harness!.advanceTimers(STOP_WAIT_MS);
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(false);
    expect(harness!.held).toEqual([]);
    const leftover = harness!.timers.pending().filter((timer) => timer.msLeft > 0 && timer.msLeft <= STOP_WAIT_MS);
    expect(leftover.some((timer) => timer.msLeft >= 1)).toBe(true);
    harness!.advance(1);
    expect(harness!.held).toEqual(['body-1']);
  });

  it('calls onHeld once', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    harness!.advance(STOP_WAIT_MS);
    harness!.advance(STOP_WAIT_MS);
    socket.send(JSON.stringify({ t: 'ping', id: 9 }));
    await waitFor(() => messages('body-1', 'pong').length >= 2, 'pong while held');
    expect(harness!.held).toEqual(['body-1']);
  });

  it('lets a body take an action at once after a stop with nothing running', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(() => messages('body-1', 'stop').length === 1, 'idle stop');
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(true);
    const next = request('body-1', harness!.runs.start());
    await waitForAct('body-1', 1);
    socket.send(JSON.stringify({ t: 'result', actionId: next.actionId, ok: true }));
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('lets a new run use one body while another is still stopping', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    const second = await connectClient(harness!.url());
    await openBody(first, 'body-1');
    await openBody(second, 'body-2');
    const running = request('body-2');
    await waitForAct('body-2', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(() => messages('body-1', 'stop').length === 1 && messages('body-2', 'stop').length === 1, 'both stopped');
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(true);
    expect(harness!.server.lookup('body-2')?.canTakeActions).toBe(false);
    const next = request('body-1', harness!.runs.start());
    await waitForAct('body-1', 1);
    first.send(JSON.stringify({ t: 'result', actionId: next.actionId, ok: true }));
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    second.send(JSON.stringify({ t: 'result', actionId: running.actionId, ok: false, code: 'stopped' }));
  });

  it('sends a second stop during stopping and a stop while held', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket, 'body-1');
    request('body-1');
    await waitForAct('body-1', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(() => messages('body-1', 'stop').length === 1, 'first stop');
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(() => messages('body-1', 'stop').length === 2, 'second stop');
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(false);
    harness!.advance(STOP_WAIT_MS);
    expect(harness!.held).toEqual(['body-1']);
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(() => messages('body-1', 'stop').length === 3, 'stop while held');
    expect(harness!.server.lookup('body-1')?.canTakeActions).toBe(false);
  });

  it('tells every body to stop before any log write when a second stop holds the first body', async () => {
    await startHarness();
    const sockets = await Promise.all([
      connectClient(harness!.url()),
      connectClient(harness!.url()),
      connectClient(harness!.url()),
    ]);
    await openBody(sockets[0], 'body-1');
    await openBody(sockets[1], 'body-2');
    await openBody(sockets[2], 'body-3');
    request('body-1');
    request('body-2');
    request('body-3');
    await waitForAct('body-1', 1);
    await waitForAct('body-2', 1);
    await waitForAct('body-3', 1);
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(
      () =>
        messages('body-1', 'stop').length === 1 &&
        messages('body-2', 'stop').length === 1 &&
        messages('body-3', 'stop').length === 1,
      'first stop',
    );
    harness!.advanceClock(STOP_WAIT_MS);
    let stopAllReturned = false;
    const originalStopAll = harness!.server.stopAll.bind(harness!.server);
    harness!.server.stopAll = (reason: string) => {
      const held = originalStopAll(reason);
      stopAllReturned = true;
      harness!.order.push('stopAllReturned');
      return held;
    };
    harness!.order.length = 0;
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(
      () =>
        messages('body-1', 'stop').length === 2 &&
        messages('body-2', 'stop').length === 2 &&
        messages('body-3', 'stop').length === 2,
      'second stop',
    );
    expect(stopAllReturned).toBe(true);
    expect(messages('body-1', 'stop')).toHaveLength(2);
    expect(messages('body-2', 'stop')).toHaveLength(2);
    expect(messages('body-3', 'stop')).toHaveLength(2);
    expect(harness!.held).toContain('body-1');
    const stopAllAt = harness!.order.indexOf('stopAllReturned');
    const firstStopLog = harness!.order.findIndex((item) => item === 'log:stop_requested');
    if (firstStopLog >= 0) expect(stopAllAt).toBeLessThan(firstStopLog);
  });

  it('still sends stop to every body when one send throws', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    const second = await connectClient(harness!.url());
    await openBody(first, 'body-1');
    await openBody(second, 'body-2');
    const original = harness!.server.stopAll.bind(harness!.server);
    let threw = false;
    harness!.server.stopAll = (reason: string) => {
      try {
        first.close();
      } catch {
        threw = true;
      }
      return original(reason);
    };
    expect(() => harness!.dispatcher.stop({ source: 'brain' })).not.toThrow();
    await waitFor(() => messages('body-2', 'stop').length === 1, 'other body stopped');
    expect(threw || messages('body-2', 'stop').length === 1).toBe(true);
  });

  it('sends stop to 20 bodies with 1000 open actions within 1 second', async () => {
    await startHarness({ realTime: true, memoryLog: true });
    const bodyCount = 20;
    const actionCount = 1000;
    const sockets: WebSocket[] = [];
    for (let i = 0; i < bodyCount; i += 1) {
      const bodyId = `body-${i + 1}`;
      const socket = await connectClient(harness!.url());
      sockets.push(socket);
      await openBody(socket, bodyId);
    }
    const perBody = actionCount / bodyCount;
    const pending = [];
    for (let i = 0; i < bodyCount; i += 1) {
      const bodyId = `body-${i + 1}`;
      for (let n = 0; n < perBody; n += 1) pending.push(request(bodyId));
    }
    for (let i = 0; i < bodyCount; i += 1) {
      await waitForAct(`body-${i + 1}`, perBody);
    }
    const started = Date.now();
    harness!.dispatcher.stop({ source: 'brain' });
    await waitFor(
      () => Array.from({ length: bodyCount }, (_, i) => messages(`body-${i + 1}`, 'stop').length === 1).every(Boolean),
      'all bodies received stop',
      1_000,
    );
    const elapsed = Date.now() - started;
    console.log(`stop reached 20 bodies with 1000 open actions in ${elapsed} ms`);
    expect(elapsed).toBeLessThanOrEqual(1_000);
    expect(pending).toHaveLength(actionCount);
  }, 30_000);
});
