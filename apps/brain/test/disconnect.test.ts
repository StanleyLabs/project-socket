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
import { ActionLogError, openActionLog, type ActionLog, type LogEntry, type NewLogEntry } from '../src/log/action-log.ts';
import { loadPolicy } from '../src/policy/cedar.ts';
import { createDispatcher, type BodyLink, type BodyLookup, type RequestResult } from '../src/actions/dispatcher.ts';
import { startBodyServer, type BodyServer } from '../src/server/server.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

type Act = Extract<BrainToBody, { t: 'act' }>;
type ResultMessage = Extract<BodyToBrain, { t: 'result' }>;
const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));
const START = 1_800_000_000_000;
const STOP_WAIT_MS = 500;
const CAPABILITY: Capability = {
  name: 'sim.echo',
  description: 'Echo',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
};

type FakeBody = BodyLookup & {
  bodyId: string;
  state: 'open' | 'stopping' | 'held' | 'gone';
  open: number;
  deadline: number | null;
};

let folders: DataFolder[] = [];
let buses: EventBus[] = [];
let temps: string[] = [];
let logs: ActionLog[] = [];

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
      manyCalls.push(entries);
      if (fail) throw new ActionLogError('write_failed', 'forced write_failed');
      return entries.map((entry) => this.append(entry));
    },
    entries() {
      return stored;
    },
  };
}

function harness(options?: { onError?: (error: unknown) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'disconnect-'));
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
  const bodies = new Map<string, FakeBody>([
    [
      'sim-1',
      {
        bodyId: 'sim-1',
        kind: 'sim',
        capabilities: [CAPABILITY],
        canTakeActions: true,
        state: 'open',
        open: 0,
        deadline: null,
      },
    ],
    [
      'sim-2',
      {
        bodyId: 'sim-2',
        kind: 'sim',
        capabilities: [CAPABILITY],
        canTakeActions: true,
        state: 'open',
        open: 0,
        deadline: null,
      },
    ],
  ]);

  const applyStop = (body: FakeBody) => {
    if (body.state === 'held' || body.state === 'gone') return;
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

  const link: BodyLink = {
    lookup(bodyId) {
      const body = bodies.get(bodyId);
      if (!body || body.state === 'gone') return undefined;
      return { kind: body.kind, capabilities: body.capabilities, canTakeActions: body.canTakeActions };
    },
    sendAct(bodyId, message) {
      const body = bodies.get(bodyId);
      if (!body || body.state === 'gone' || !body.canTakeActions) return 'not_sent';
      sent.push({ bodyId, message });
      body.open += 1;
      return 'sent';
    },
    stopAll() {
      const held: string[] = [];
      for (const body of bodies.values()) {
        const before = body.state;
        applyStop(body);
        if (before !== 'held' && body.state === 'held') held.push(body.bodyId);
      }
      return held;
    },
    stopBody(bodyId) {
      const body = bodies.get(bodyId);
      if (!body) return [];
      const before = body.state;
      applyStop(body);
      return before !== 'held' && body.state === 'held' ? [body.bodyId] : [];
    },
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

  return {
    clock,
    log,
    runs,
    dispatcher,
    runId,
    sent,
    bodies,
    errors,
    advance(ms: number) {
      mono += ms;
      wall += ms;
    },
    expiresAt() {
      return clock.now() + 60_000;
    },
    confirm(bodyId: string, actionId: string, result: { ok: boolean; code?: string } = { ok: true }) {
      dispatcher.onResult(bodyId, { t: 'result', actionId, ...result });
      const body = bodies.get(bodyId);
      if (!body) return;
      body.open = Math.max(0, body.open - 1);
    },
    hold(bodyId: string) {
      const body = bodies.get(bodyId);
      if (!body) return;
      body.state = 'held';
      body.canTakeActions = false;
      dispatcher.onHeld(bodyId);
    },
    drop(bodyId: string) {
      const body = bodies.get(bodyId);
      if (!body) return;
      body.state = 'gone';
      body.canTakeActions = false;
      dispatcher.onDisconnect(bodyId);
    },
    reconnect(bodyId: string) {
      const body = bodies.get(bodyId);
      if (!body) return;
      body.state = 'open';
      body.canTakeActions = true;
      body.open = 0;
      body.deadline = null;
    },
  };
}

function request(
  h: ReturnType<typeof harness>,
  extra: Partial<{ runId: string; bodyId: string; expiresAt: number }> = {},
): RequestResult {
  return h.dispatcher.request(extra.runId ?? h.runId, extra.bodyId ?? 'sim-1', 'sim.echo', {}, extra.expiresAt ?? h.expiresAt());
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string, ms = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function hello(bodyId: string) {
  return { t: 'hello' as const, protocolVersion: 1, bodyId, kind: 'sim' as const, capabilities: [CAPABILITY] };
}

type SocketHarness = {
  dir: string;
  folder: DataFolder;
  log: ActionLog;
  clock: BrainClock;
  bus: EventBus;
  runs: ReturnType<typeof createRuns>;
  dispatcher: ReturnType<typeof createDispatcher>;
  server: BodyServer;
  sockets: WebSocket[];
  received: Map<string, BrainToBody[]>;
  runId: string;
  failLog: boolean;
  url(): string;
};

let socketHarness: SocketHarness | undefined;

async function startSocketHarness(options?: { failLog?: boolean }): Promise<SocketHarness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'disconnect-ws-'));
  const folder = openDataFolder(dir);
  const clock = createBrainClock();
  const log = openActionLog(folder, clock);
  const bus = createEventBus({ onError() {} });
  const runs = createRuns();
  const received = new Map<string, BrainToBody[]>();
  const runtime: { dispatcher?: ReturnType<typeof createDispatcher> } = {};
  const failLog = options?.failLog === true;
  const server = await startBodyServer({
    port: 0,
    brainNumber: folder.brainNumber,
    clock,
    timers: {
      setTimeout(callback, ms) {
        return setTimeout(callback, ms);
      },
      clearTimeout(handle) {
        clearTimeout(handle as NodeJS.Timeout);
      },
    },
    log: {
      append(entry) {
        return log.append(entry);
      },
    },
    bus,
    onError() {},
    onUserStop() {},
    onHeld(bodyId) {
      runtime.dispatcher?.onHeld(bodyId);
    },
    onResult(bodyId, message: ResultMessage) {
      runtime.dispatcher?.onResult(bodyId, message);
    },
    onDisconnect(bodyId) {
      runtime.dispatcher?.onDisconnect(bodyId);
    },
  });
  const bodies: BodyLink = {
    lookup(bodyId) {
      return server.lookup(bodyId);
    },
    sendAct(bodyId, message) {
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
        if (failLog) throw new Error(`log write failed for ${entry.kind}`);
        return log.append(entry);
      },
      appendMany(entries) {
        if (failLog) throw new Error(`log write failed for ${entries[0]?.kind ?? 'batch'}`);
        return log.appendMany(entries);
      },
    },
    bus,
    runs,
    policy: loadPolicy(defaultPolicyPath),
    bodies,
    onError() {},
  });
  const created: SocketHarness = {
    dir,
    folder,
    log,
    clock,
    bus,
    runs,
    dispatcher: runtime.dispatcher,
    server,
    sockets: [],
    received,
    runId: runs.start(),
    failLog,
    url() {
      return `ws://127.0.0.1:${server.port}`;
    },
  };
  socketHarness = created;
  return created;
}

async function stopSocketHarness(): Promise<void> {
  const current = socketHarness;
  socketHarness = undefined;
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
  socketHarness?.sockets.push(socket);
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
    if (!decoded.ok || !socketHarness) return;
    const list = socketHarness.received.get(bodyId) ?? [];
    list.push(decoded.message);
    socketHarness.received.set(bodyId, list);
  });
}

function messages(bodyId: string, type: BrainToBody['t']): BrainToBody[] {
  return (socketHarness?.received.get(bodyId) ?? []).filter((message) => message.t === type);
}

async function openBody(socket: WebSocket, bodyId: string, pingId = 1): Promise<void> {
  const welcomesBefore = messages(bodyId, 'welcome').length;
  const pongsBefore = messages(bodyId, 'pong').length;
  listen(socket, bodyId);
  socket.send(JSON.stringify(hello(bodyId)));
  await waitFor(() => messages(bodyId, 'welcome').length === welcomesBefore + 1, `welcome ${bodyId}`);
  socket.send(JSON.stringify({ t: 'ping', id: pingId }));
  await waitFor(() => messages(bodyId, 'pong').length >= pongsBefore + 1, `pong ${bodyId}`);
  await waitFor(() => socketHarness?.server.lookup(bodyId)?.canTakeActions === true, `open ${bodyId}`);
}

describe('disconnect', () => {
  afterEach(async () => {
    await stopSocketHarness();
  });

  it('marks sent actions unknown with body_disconnected and resolves at once', async () => {
    const h = harness();
    const first = request(h);
    const second = request(h);
    h.drop('sim-1');
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    await expect(second.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    expect(h.runs.isActive(h.runId)).toBe(true);
    expect(h.runs.counts().openActions).toBe(0);
  });

  it('marks stopping actions unknown when the body disconnects during a stop', async () => {
    const h = harness();
    const pending = request(h);
    h.dispatcher.stop({ source: 'brain' });
    h.drop('sim-1');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
  });

  it('stops waiting for actions that were already unknown when the body was held', async () => {
    const h = harness();
    const pending = request(h);
    h.dispatcher.stop({ source: 'brain' });
    h.advance(STOP_WAIT_MS);
    h.hold('sim-1');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    h.drop('sim-1');
    expect(h.runs.counts().openActions).toBe(0);
    h.confirm('sim-1', pending.actionId, { ok: false, code: 'stopped' });
    expect(h.log.entries().some((entry) => entry.kind === 'late_result' || entry.kind === 'duplicate_result')).toBe(true);
  });

  it('still resolves every promise when the log write fails', async () => {
    const h = harness();
    const pending = request(h);
    h.log.failNext();
    expect(() => h.drop('sim-1')).not.toThrow();
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    expect(h.log.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(0);
    h.log.allow();
    h.dispatcher.flush();
    expect(h.log.entries().filter((entry) => entry.kind === 'unknown')).toHaveLength(1);
  });

  it('saves every unknown ending from one disconnect in a single batch', async () => {
    const h = harness();
    const pending = Array.from({ length: 25 }, () => request(h));
    const manyBefore = h.log.manyCalls.length;
    h.drop('sim-1');
    expect(h.log.manyCalls.length).toBe(manyBefore + 1);
    expect(h.log.manyCalls.at(-1)?.filter((entry) => entry.kind === 'unknown')).toHaveLength(25);
    for (const item of pending) {
      await expect(item.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    }
  });

  it('does not end the run, and does not send the old action again after reconnect', async () => {
    const h = harness();
    const pending = request(h);
    const oldId = pending.actionId;
    h.drop('sim-1');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    expect(h.runs.isActive(h.runId)).toBe(true);
    h.reconnect('sim-1');
    const next = request(h);
    expect(h.sent.map((item) => item.message.actionId)).toEqual([oldId, next.actionId]);
    h.confirm('sim-1', next.actionId);
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('leaves actions on other bodies alone', async () => {
    const h = harness();
    const first = request(h, { bodyId: 'sim-1' });
    const second = request(h, { bodyId: 'sim-2' });
    h.drop('sim-1');
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    h.confirm('sim-2', second.actionId);
    await expect(second.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(h.runs.isActive(h.runId)).toBe(true);
  });

  it('never throws, even if onError throws', () => {
    const h = harness({
      onError: () => {
        throw new Error('onError failed');
      },
    });
    request(h);
    expect(() => h.drop('sim-1')).not.toThrow();
  });

  it('resolves every open promise when the server closes', async () => {
    await startSocketHarness();
    const socket = await connectClient(socketHarness!.url());
    await openBody(socket, 'body-1');
    const first = socketHarness!.dispatcher.request(socketHarness!.runId, 'body-1', 'sim.echo', {}, socketHarness!.clock.now() + 60_000);
    const second = socketHarness!.dispatcher.request(socketHarness!.runId, 'body-1', 'sim.echo', {}, socketHarness!.clock.now() + 60_000);
    await waitFor(() => messages('body-1', 'act').length === 2, 'two acts');
    await socketHarness!.server.close();
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
    await expect(second.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'body_disconnected' });
  });

  it('resolves every promise exactly once while 20 bodies connect and disconnect at random', async () => {
    await startSocketHarness();
    const bodyCount = 20;
    const sockets = new Map<string, WebSocket>();
    const pending: Array<{ actionId: string; outcome: Promise<unknown>; settled: number }> = [];
    let seed = 20270101;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    const connect = async (bodyId: string) => {
      if (sockets.has(bodyId)) return;
      await waitFor(() => socketHarness?.server.lookup(bodyId) === undefined, `free ${bodyId}`);
      const socket = await connectClient(socketHarness!.url());
      sockets.set(bodyId, socket);
      await openBody(socket, bodyId);
    };
    const disconnect = async (bodyId: string) => {
      const socket = sockets.get(bodyId);
      if (!socket) return;
      sockets.delete(bodyId);
      socket.close();
      await waitFor(() => socketHarness?.server.lookup(bodyId) === undefined, `disconnect ${bodyId}`);
    };

    for (let i = 0; i < bodyCount; i += 1) {
      await connect(`body-${i + 1}`);
    }

    const steps = repeatCount(80, 16);
    for (let step = 0; step < steps; step += 1) {
      const bodyId = `body-${1 + Math.floor(random() * bodyCount)}`;
      const roll = random();
      if (!sockets.has(bodyId)) {
        await connect(bodyId);
      } else if (roll < 0.35) {
        await disconnect(bodyId);
      } else {
        const item = socketHarness!.dispatcher.request(
          socketHarness!.runId,
          bodyId,
          'sim.echo',
          {},
          socketHarness!.clock.now() + 60_000,
        );
        const tracked = { actionId: item.actionId, outcome: item.outcome, settled: 0 };
        void item.outcome.then(() => {
          tracked.settled += 1;
        });
        pending.push(tracked);
      }
    }

    for (const bodyId of [...sockets.keys()]) await disconnect(bodyId);
    await waitFor(
      () => Array.from({ length: bodyCount }, (_, i) => socketHarness?.server.lookup(`body-${i + 1}`) === undefined).every(Boolean),
      'all disconnected',
    );

    await Promise.all(pending.map((item) => item.outcome));
    await sleep(20);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((item) => item.settled === 1)).toBe(true);
  }, 30_000);
});
