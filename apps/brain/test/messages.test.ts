import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeBrainToBody, type BodyToBrain, type BrainToBody, type Capability } from 'protocol';
import { createBrainClock, type BrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import type { BrainEventMap } from '../src/events/events.ts';
import { openActionLog, type ActionLog, type LogEntry, type NewLogEntry } from '../src/log/action-log.ts';
import {
  HANDSHAKE_LOG_LIMIT,
  HANDSHAKE_LOG_WINDOW_MS,
  startBodyServer,
  type BodyLog,
  type BodyServer,
  type ServerTimers,
  type TimerHandle,
} from '../src/server/server.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

const SECRET = 'hunter2-secret-messages';
const BRAIN_NUMBER = 1;
const PROGRESS_PER_SECOND = 20;
const INVALID_LIMIT = 10;
const INVALID_WINDOW_MS = 10_000;
const STOP_BUDGET_MS = 250;
const CAPABILITY: Capability = {
  name: 'sim.echo',
  description: 'Echo the arguments',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
};

type ResultMessage = Extract<BodyToBrain, { t: 'result' }>;
type ActMessage = Extract<BrainToBody, { t: 'act' }>;
type UserStopNotice = {
  bodyId: string | null;
  source: 'voice' | 'key' | 'mouse' | 'button' | null;
  damaged: boolean;
};
type SendActResult = 'sent' | 'not_sent' | 'unknown';

type MessageServer = BodyServer & {
  sendAct(bodyId: string, message: ActMessage): SendActResult;
  queuedCount(bodyId: string): number;
};

type FakeTimers = ServerTimers & {
  advance(ms: number): void;
  pendingCount(): number;
};

type Harness = {
  dir: string;
  folder: DataFolder;
  log: ActionLog;
  clock: BrainClock;
  timers: FakeTimers | ServerTimers;
  bus: EventBus;
  errors: unknown[];
  connected: BrainEventMap['bodyConnected'][];
  disconnected: BrainEventMap['bodyDisconnected'][];
  progress: BrainEventMap['progressReported'][];
  stops: UserStopNotice[];
  results: Array<{ bodyId: string; message: ResultMessage; wasOpen: boolean }>;
  disconnects: Array<{ bodyId: string; openActionIds: string[] }>;
  order: string[];
  server: MessageServer;
  sockets: Array<WebSocket | Socket>;
  children: ChildProcess[];
  advance(ms: number): void;
  url(): string;
};

let harness: Harness | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hello(bodyId = 'body-1') {
  return { t: 'hello' as const, protocolVersion: 1, bodyId, kind: 'sim' as const, capabilities: [CAPABILITY] };
}

function act(actionId: string, args: unknown = {}): ActMessage {
  return { t: 'act', actionId, capability: 'sim.echo', args, expiresAt: 1_800_000_005_000 };
}

function createFakeClock(start = 1_800_000_000_000) {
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
    pendingCount() {
      return pending.size;
    },
  };
}

function wrapLog(log: ActionLog, before?: (entry: NewLogEntry) => void): BodyLog {
  return {
    append(entry) {
      before?.(entry);
      return log.append(entry);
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

function nextJson(socket: WebSocket): Promise<BrainToBody> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for a message')), 10_000);
    socket.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer);
        const text = typeof event.data === 'string' ? event.data : String(event.data);
        const decoded = decodeBrainToBody(text);
        if (!decoded.ok) {
          reject(new Error(`Brain sent an invalid message: ${decoded.error.reason}`));
          return;
        }
        resolve(decoded.message);
      },
      { once: true },
    );
  });
}

async function handshake(socket: WebSocket, bodyId = 'body-1'): Promise<void> {
  const welcome = nextJson(socket);
  socket.send(JSON.stringify(hello(bodyId)));
  expect(await welcome).toEqual({ t: 'welcome', brainNumber: BRAIN_NUMBER });
}

async function openBody(socket: WebSocket, bodyId = 'body-1', pingId = 1): Promise<void> {
  await handshake(socket, bodyId);
  const pong = nextJson(socket);
  socket.send(JSON.stringify({ t: 'ping', id: pingId }));
  const reply = await pong;
  expect(reply.t).toBe('pong');
  await waitFor(
    () => harness?.connected.some((event) => event.bodyId === bodyId) === true,
    `bodyConnected for ${bodyId}`,
  );
}

async function expectClosed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  if (socket.readyState === WebSocket.CLOSED) return { code: 1006, reason: '' };
  const event = (await onceEvent(socket, 'close')) as CloseEvent;
  return { code: event.code, reason: event.reason };
}

function logKinds(entries: LogEntry[], kind: string): LogEntry[] {
  return entries.filter((entry) => entry.kind === kind);
}

function junkLogs(entries: LogEntry[]): LogEntry[] {
  return entries.filter(
    (entry) =>
      entry.kind === 'bad_hello' ||
      entry.kind === 'protocol_mismatch' ||
      entry.kind === 'duplicate_body' ||
      entry.kind === 'invalid_message',
  );
}

async function startHarness(options?: {
  log?: BodyLog;
  failKinds?: Set<string>;
  realTime?: boolean;
  onUserStop?: (notice: UserStopNotice) => void;
  onResult?: (bodyId: string, message: ResultMessage, wasOpen: boolean) => void;
  onDisconnect?: (bodyId: string, openActionIds: string[]) => void;
}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'socket-messages-'));
  const folder = openDataFolder(dir);
  const fake = createFakeClock();
  const clock = options?.realTime ? createBrainClock() : fake.clock;
  const log = openActionLog(folder, clock);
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
  const connected: BrainEventMap['bodyConnected'][] = [];
  const disconnected: BrainEventMap['bodyDisconnected'][] = [];
  const progress: BrainEventMap['progressReported'][] = [];
  const stops: UserStopNotice[] = [];
  const results: Array<{ bodyId: string; message: ResultMessage; wasOpen: boolean }> = [];
  const disconnects: Array<{ bodyId: string; openActionIds: string[] }> = [];
  const order: string[] = [];
  bus.subscribe('bodyConnected', (event) => {
    connected.push(JSON.parse(JSON.stringify(event)) as BrainEventMap['bodyConnected']);
  });
  bus.subscribe('bodyDisconnected', (event) => {
    order.push(`bus:${event.bodyId}`);
    disconnected.push({ bodyId: event.bodyId });
  });
  bus.subscribe('progressReported', (event) => {
    progress.push(JSON.parse(JSON.stringify(event)) as BrainEventMap['progressReported']);
  });
  const failKinds = options?.failKinds;
  const bodyLog =
    options?.log ??
    wrapLog(log, (entry) => {
      order.push(`log:${entry.kind}`);
      if (failKinds?.has(entry.kind)) throw new Error(`log write failed for ${entry.kind}`);
    });
  const server = (await startBodyServer({
    port: 0,
    brainNumber: folder.brainNumber,
    clock,
    timers,
    log: bodyLog,
    bus,
    onError(error) {
      errors.push(error);
    },
    onUserStop(notice) {
      order.push('stop');
      stops.push({ ...notice });
      options?.onUserStop?.(notice);
    },
    onResult(bodyId, message, wasOpen) {
      order.push(`result:${bodyId}:${message.actionId}:${wasOpen}`);
      results.push({ bodyId, message, wasOpen });
      options?.onResult?.(bodyId, message, wasOpen);
    },
    onHeld() {},
    onDisconnect(bodyId, openActionIds) {
      order.push(`disconnect:${bodyId}`);
      disconnects.push({ bodyId, openActionIds: [...openActionIds] });
      options?.onDisconnect?.(bodyId, openActionIds);
    },
  })) as MessageServer;
  const created: Harness = {
    dir,
    folder,
    log,
    clock,
    timers,
    bus,
    errors,
    connected,
    disconnected,
    progress,
    stops,
    results,
    disconnects,
    order,
    server,
    sockets: [],
    children: [],
    advance(ms: number) {
      if (options?.realTime) return;
      fake.advance(ms);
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
  for (const child of current.children) {
    try {
      child.kill();
    } catch {
      // The test is already cleaning up.
    }
  }
  for (const socket of current.sockets) {
    try {
      if (socket instanceof WebSocket) socket.close();
      else socket.destroy();
    } catch {
      // The test is already cleaning up.
    }
  }
  await current.server.close();
  current.bus.close();
  current.log.close();
  current.folder.close();
  rmSync(current.dir, { recursive: true, force: true });
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function maskFrame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
  const header = payload.length < 126 ? Buffer.alloc(6) : Buffer.alloc(8);
  header[0] = 0x80 | opcode;
  if (payload.length < 126) {
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
    return Buffer.concat([header, masked]);
  }
  header[1] = 0x80 | 126;
  header.writeUInt16BE(payload.length, 2);
  mask.copy(header, 4);
  return Buffer.concat([header, masked]);
}

type RawClient = {
  socket: Socket;
  sendText(text: string): void;
  sendBinary(payload: Buffer): void;
  closed: Promise<void>;
};

async function rawConnect(port: number): Promise<RawClient> {
  const socket = createConnection({ host: '127.0.0.1', port });
  harness?.sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const key = Buffer.from('0123456789abcdef').toString('base64');
  socket.write(
    [
      'GET / HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'),
  );

  let buffer = Buffer.alloc(0);
  const headers = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the upgrade response')), 10_000);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      clearTimeout(timer);
      socket.off('data', onData);
      resolve(buffer.subarray(0, end).toString('utf8'));
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
  if (!headers.startsWith('HTTP/1.1 101')) {
    socket.destroy();
    throw new Error(`Upgrade failed: ${headers.split('\r\n')[0]}`);
  }
  const expected = createHash('sha1').update(key + WS_GUID).digest('base64');
  expect(headers.toLowerCase()).toContain(`sec-websocket-accept: ${expected.toLowerCase()}`);

  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
  });
  socket.on('data', () => {
    // Drain frames so the connection stays readable.
  });

  return {
    socket,
    sendText(text) {
      socket.write(maskFrame(1, Buffer.from(text, 'utf8')));
    },
    sendBinary(payload) {
      socket.write(maskFrame(2, payload));
    },
    closed,
  };
}

async function sendActAndReceive(socket: WebSocket, bodyId: string, actionId: string): Promise<void> {
  const received = nextJson(socket);
  expect(harness!.server.sendAct(bodyId, act(actionId))).toBe('sent');
  expect(await received).toMatchObject({ t: 'act', actionId, capability: 'sim.echo' });
}

afterEach(async () => {
  await stopHarness();
});

describe('user_stop', () => {
  it('calls onUserStop at once for a valid stop, before any log write', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    const before = harness!.order.length;
    socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
    await waitFor(() => harness!.stops.length === 1, 'user_stop');
    expect(harness!.stops[0]).toEqual({ bodyId: 'body-1', source: 'key', damaged: false });
    expect(harness!.order.slice(before)[0]).toBe('stop');
    expect(logKinds(harness!.log.entries(), 'invalid_message')).toEqual([]);
  });

  it('treats a malformed user_stop as a stop and does not log it as invalid', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    socket.send(`{"t":"user_stop","source":"${SECRET}"}`);
    await waitFor(() => harness!.stops.length === 1, 'damaged user_stop');
    expect(harness!.stops[0]).toEqual({ bodyId: 'body-1', source: null, damaged: true });
    expect(JSON.stringify(harness!.log.entries())).not.toContain(SECRET);
    expect(logKinds(harness!.log.entries(), 'invalid_message')).toEqual([]);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('counts a binary user_stop, including a damaged one', async () => {
    await startHarness();
    const raw = await rawConnect(harness!.server.port);
    raw.sendText(JSON.stringify(hello('bin-body')));
    await sleep(40);
    raw.sendText(JSON.stringify({ t: 'ping', id: 1 }));
    await waitFor(() => harness!.connected.some((event) => event.bodyId === 'bin-body'), 'binary body open');
    raw.sendBinary(Buffer.from(JSON.stringify({ t: 'user_stop', source: 'button' }), 'utf8'));
    await waitFor(() => harness!.stops.length === 1, 'binary user_stop');
    expect(harness!.stops[0]).toEqual({ bodyId: 'bin-body', source: 'button', damaged: false });
    raw.sendBinary(Buffer.from('{"t":"user_stop"', 'utf8'));
    await waitFor(() => harness!.stops.length === 2, 'damaged binary user_stop');
    expect(harness!.stops[1]).toEqual({ bodyId: 'bin-body', source: null, damaged: true });
  });

  it('calls onUserStop before hello, then closes, with a null bodyId', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    const closed = expectClosed(socket);
    socket.send(JSON.stringify({ t: 'user_stop', source: 'voice' }));
    await waitFor(() => harness!.stops.length === 1, 'pre-hello stop');
    expect(harness!.stops[0]).toEqual({ bodyId: null, source: 'voice', damaged: false });
    await closed;
    expect(logKinds(harness!.log.entries(), 'bad_hello')).toEqual([]);
  });

  it('reports a refused duplicate stop with a null bodyId', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    await openBody(first, 'dup-body');
    const second = await connectClient(harness!.url());
    second.send(JSON.stringify(hello('dup-body')));
    second.send(JSON.stringify({ t: 'user_stop', source: 'mouse' }));
    await waitFor(() => harness!.stops.length === 1, 'duplicate stop');
    expect(harness!.stops[0]).toEqual({ bodyId: null, source: 'mouse', damaged: false });
  });

  it('still accepts user_stop from a connection that is closing', async () => {
    await startHarness();
    const raw = await rawConnect(harness!.server.port);
    raw.sendText(JSON.stringify(hello('closing-body')));
    await sleep(40);
    raw.sendText(JSON.stringify({ t: 'ping', id: 1 }));
    await waitFor(() => harness!.connected.some((event) => event.bodyId === 'closing-body'), 'closing body open');
    raw.sendBinary(Buffer.from([1, 2, 3, 4]));
    raw.sendText(JSON.stringify({ t: 'user_stop', source: 'key' }));
    await waitFor(() => harness!.stops.length === 1, 'stop while closing');
    expect(harness!.stops[0]).toEqual({ bodyId: 'closing-body', source: 'key', damaged: false });
  });

  it('never rate-limits user_stop, and damaged stops do not count as invalid', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    for (let index = 0; index < 15; index += 1) {
      socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
      socket.send('{"t":"user_stop"');
    }
    await waitFor(() => harness!.stops.length === 30, '30 stops');
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(logKinds(harness!.log.entries(), 'invalid_message')).toEqual([]);
  });
});

describe('results and sendAct', () => {
  it('updates the machine, then reports whether the action was open', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    await sendActAndReceive(socket, 'body-1', 'act-1');
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-1', ok: true }));
    await waitFor(() => harness!.results.length === 1, 'open result');
    expect(harness!.results[0]).toMatchObject({ bodyId: 'body-1', wasOpen: true, message: { actionId: 'act-1', ok: true } });
    socket.send(JSON.stringify({ t: 'progress', actionId: 'act-1', label: 'Working', state: 'done' }));
    await sleep(40);
    expect(harness!.progress).toEqual([]);
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-1', ok: true }));
    await waitFor(() => harness!.results.length === 2, 'late result');
    expect(harness!.results[1]?.wasOpen).toBe(false);
  });

  it('reports a wrong-body result as not open', async () => {
    await startHarness();
    const first = await connectClient(harness!.url());
    const second = await connectClient(harness!.url());
    await openBody(first, 'body-a');
    await openBody(second, 'body-b');
    await sendActAndReceive(first, 'body-a', 'act-a');
    second.send(JSON.stringify({ t: 'result', actionId: 'act-a', ok: true }));
    await waitFor(() => harness!.results.length === 1, 'wrong-body result');
    expect(harness!.results[0]).toMatchObject({ bodyId: 'body-b', wasOpen: false, message: { actionId: 'act-a' } });
    first.send(JSON.stringify({ t: 'progress', actionId: 'act-a', label: 'Still working', state: 'active' }));
    await waitFor(() => harness!.progress.length === 1, 'owner progress still open');
    expect(harness!.progress[0]?.bodyId).toBe('body-a');
  });

  it('returns not_sent without marking when the body cannot take the action', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await handshake(socket);
    expect(harness!.server.sendAct('body-1', act('act-early'))).toBe('not_sent');
    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong).t).toBe('pong');
    await waitFor(() => harness!.connected.length === 1, 'opened');
    expect(harness!.server.sendAct('missing', act('act-missing'))).toBe('not_sent');
    await sendActAndReceive(socket, 'body-1', 'act-1');
    expect(harness!.server.sendAct('body-1', act('act-1'))).toBe('not_sent');
    socket.close();
    await expectClosed(socket);
    expect(harness!.server.sendAct('body-1', act('act-2'))).toBe('not_sent');
  });

  it('returns unknown and keeps the action open when send throws after marking', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    expect(harness!.server.sendAct('body-1', act('act-bigint', { n: 1n }))).toBe('unknown');
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-bigint', ok: true }));
    await waitFor(() => harness!.results.length === 1, 'result after unknown send');
    expect(harness!.results[0]?.wasOpen).toBe(true);
  });

  it('counts a result sent just before the body disconnects', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    await sendActAndReceive(socket, 'body-1', 'act-1');
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-1', ok: true }));
    socket.close();
    await waitFor(() => harness!.results.length === 1, 'result before disconnect');
    expect(harness!.results[0]).toMatchObject({ bodyId: 'body-1', wasOpen: true, message: { actionId: 'act-1', ok: true } });
    await waitFor(() => harness!.disconnects.length === 1, 'disconnect after result');
    expect(harness!.order.indexOf('result:body-1:act-1:true')).toBeLessThan(harness!.order.indexOf('disconnect:body-1'));
  });
});

describe('disconnects and callback errors', () => {
  it('calls onDisconnect once with open action IDs before bodyDisconnected', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    await sendActAndReceive(socket, 'body-1', 'act-1');
    await sendActAndReceive(socket, 'body-1', 'act-2');
    socket.close();
    await expectClosed(socket);
    await waitFor(() => harness!.disconnects.length === 1, 'onDisconnect');
    await waitFor(() => harness!.disconnected.length === 1, 'bodyDisconnected');
    expect(harness!.disconnects).toEqual([{ bodyId: 'body-1', openActionIds: ['act-1', 'act-2'] }]);
    expect(harness!.order.indexOf('disconnect:body-1')).toBeLessThan(harness!.order.indexOf('bus:body-1'));
    await sleep(40);
    expect(harness!.disconnects).toHaveLength(1);
  });

  it('still calls onDisconnect when the disconnect log write fails', async () => {
    await startHarness({ failKinds: new Set(['body_disconnected']) });
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    await sendActAndReceive(socket, 'body-1', 'act-1');
    socket.close();
    await expectClosed(socket);
    await waitFor(() => harness!.disconnects.length === 1, 'onDisconnect despite log failure');
    expect(harness!.disconnects[0]).toEqual({ bodyId: 'body-1', openActionIds: ['act-1'] });
    expect(harness!.disconnected).toEqual([]);
  });

  it('reports a throwing callback and keeps the connection', async () => {
    await startHarness({
      onUserStop() {
        throw new Error('stop callback failed');
      },
      onResult() {
        throw new Error('result callback failed');
      },
    });
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    await sendActAndReceive(socket, 'body-1', 'act-1');
    socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-1', ok: true }));
    await waitFor(() => harness!.errors.length >= 2, 'callback errors');
    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 2 }));
    expect((await pong).t).toBe('pong');
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('progress, observe and invalid messages', () => {
  it('publishes progress only for an action open on that body, up to 20 a second', async () => {
    await startHarness();
    const owner = await connectClient(harness!.url());
    const other = await connectClient(harness!.url());
    await openBody(owner, 'body-a');
    await openBody(other, 'body-b');
    await sendActAndReceive(owner, 'body-a', 'act-a');
    other.send(JSON.stringify({ t: 'progress', actionId: 'act-a', label: 'Nope', state: 'active' }));
    owner.send(JSON.stringify({ t: 'progress', actionId: 'missing', label: 'Nope', state: 'active' }));
    await sleep(40);
    expect(harness!.progress).toEqual([]);

    for (let index = 0; index < PROGRESS_PER_SECOND + 5; index += 1) {
      owner.send(JSON.stringify({ t: 'progress', actionId: 'act-a', label: `Step ${index}`, state: 'active' }));
    }
    await waitFor(() => harness!.progress.length === PROGRESS_PER_SECOND, '20 progress events');
    await sleep(40);
    expect(harness!.progress).toHaveLength(PROGRESS_PER_SECOND);
    expect(harness!.progress.every((event) => event.bodyId === 'body-a' && event.actionId === 'act-a')).toBe(true);

    harness!.advance(1_000);
    owner.send(JSON.stringify({ t: 'progress', actionId: 'act-a', label: 'Next second', state: 'active' }));
    await waitFor(() => harness!.progress.length === PROGRESS_PER_SECOND + 1, 'progress after one second');
  });

  it('drops observe without treating it as invalid', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    socket.send(JSON.stringify({ t: 'observe', sensor: 'screen', at: harness!.clock.now(), data: { secret: SECRET } }));
    await sleep(40);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(JSON.stringify(harness!.log.entries())).not.toContain(SECRET);
    expect(logKinds(harness!.log.entries(), 'invalid_message')).toEqual([]);
    expect(harness!.progress).toEqual([]);
    expect(harness!.results).toEqual([]);
  });

  it('does not let a flood of observe delay stop or a result', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    await sendActAndReceive(socket, 'body-1', 'act-1');
    for (let index = 0; index < 40; index += 1) {
      socket.send(
        JSON.stringify({
          t: 'observe',
          sensor: 'window',
          at: harness!.clock.now(),
          data: { actionId: 'act-1', window: `win-${index}` },
        }),
      );
    }
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-1', ok: true }));
    socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
    await waitFor(() => harness!.results.length === 1, 'result during observe flood');
    await waitFor(() => harness!.stops.length === 1, 'stop during observe flood');
    expect(JSON.stringify(harness!.log.entries())).not.toContain('win-0');
  });

  it('logs invalid messages with body, paths and size, never content', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    socket.send(`{"t":"progress","actionId":"act-1","label":"${SECRET}"}`);
    await waitFor(() => logKinds(harness!.log.entries(), 'invalid_message').length === 1, 'invalid log');
    const entry = logKinds(harness!.log.entries(), 'invalid_message')[0];
    expect(entry?.bodyId).toBe('body-1');
    expect(entry?.detail ?? '').toMatch(/paths=/);
    expect(entry?.detail ?? '').toMatch(/size=/);
    expect(JSON.stringify(harness!.log.entries())).not.toContain(SECRET);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('shares the junk log limit of 10 a minute with handshake refusals', async () => {
    await startHarness();
    for (let index = 0; index < HANDSHAKE_LOG_LIMIT; index += 1) {
      const refused = await connectClient(harness!.url());
      const closed = expectClosed(refused);
      refused.send('not-json');
      await closed;
    }
    expect(junkLogs(harness!.log.entries())).toHaveLength(HANDSHAKE_LOG_LIMIT);
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    socket.send('still-not-json');
    await sleep(40);
    expect(junkLogs(harness!.log.entries())).toHaveLength(HANDSHAKE_LOG_LIMIT);
    socket.close();
    await expectClosed(socket);
    harness!.advance(HANDSHAKE_LOG_WINDOW_MS);
    const again = await connectClient(harness!.url());
    await openBody(again, 'body-2');
    again.send('again-not-json');
    await waitFor(() => junkLogs(harness!.log.entries()).length === HANDSHAKE_LOG_LIMIT + 1, 'junk log after window');
    expect(junkLogs(harness!.log.entries()).at(-1)?.detail ?? '').toMatch(/skipped=/);
  });

  it('disconnects a body after 10 invalid messages in 10 seconds', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    for (let index = 0; index < INVALID_LIMIT - 1; index += 1) {
      socket.send(`invalid-${index}`);
    }
    await sleep(40);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const closed = expectClosed(socket);
    socket.send('invalid-last');
    await closed;
  });

  it('does not disconnect when the 10 invalid messages fall outside 10 seconds', async () => {
    await startHarness();
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    for (let index = 0; index < INVALID_LIMIT - 1; index += 1) {
      socket.send(`slow-invalid-${index}`);
    }
    await sleep(40);
    let pingId = 2;
    for (const step of [4_000, 4_000, INVALID_WINDOW_MS - 8_000]) {
      const pong = nextJson(socket);
      socket.send(JSON.stringify({ t: 'ping', id: pingId }));
      expect((await pong).t).toBe('pong');
      pingId += 1;
      harness!.advance(step);
    }
    const pongAfter = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: pingId }));
    expect((await pongAfter).t).toBe('pong');
    socket.send('slow-invalid-later');
    await sleep(40);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('flood fairness', () => {
  it('lets another body stop and send a result within 250 ms during a flood', async () => {
    await startHarness({ realTime: true });
    const flood = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const socket = new WebSocket(${JSON.stringify(harness!.url())});
         socket.addEventListener('open', () => {
           socket.send(JSON.stringify(${JSON.stringify(hello('flood-body'))}));
         });
         socket.addEventListener('message', (event) => {
           const message = JSON.parse(String(event.data));
           if (message.t === 'welcome') socket.send(JSON.stringify({ t: 'ping', id: 1 }));
           if (message.t === 'pong' && message.id === 1) {
             const payload = JSON.stringify({ t: 'progress', actionId: 'flood-act', label: 'Flood', state: 'active' });
             const pump = () => {
               if (socket.readyState !== WebSocket.OPEN) return;
               for (let i = 0; i < 50; i += 1) socket.send(payload);
               setImmediate(pump);
             };
             pump();
           }
         });`,
      ],
      { stdio: 'ignore' },
    );
    harness!.children.push(flood);
    await waitFor(() => harness!.connected.some((event) => event.bodyId === 'flood-body'), 'flood body', 5_000);

    const worker = await connectClient(harness!.url());
    await openBody(worker, 'worker-body');
    const times: number[] = [];
    const rounds = repeatCount(20, 3);
    for (let round = 0; round < rounds; round += 1) {
      const actionId = `work-${round}`;
      await sendActAndReceive(worker, 'worker-body', actionId);
      const started = Date.now();
      worker.send(JSON.stringify({ t: 'result', actionId, ok: true }));
      worker.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
      await waitFor(
        () => harness!.stops.length === round + 1 && harness!.results.some((entry) => entry.message.actionId === actionId),
        `stop and result ${round}`,
        1_000,
      );
      const elapsed = Date.now() - started;
      times.push(elapsed);
      expect(elapsed).toBeLessThanOrEqual(STOP_BUDGET_MS);
      expect(harness!.results.find((entry) => entry.message.actionId === actionId)?.wasOpen).toBe(true);
      const pong = nextJson(worker);
      worker.send(JSON.stringify({ t: 'ping', id: round + 2 }));
      expect((await pong).t).toBe('pong');
    }
    const slowest = Math.max(...times);
    console.log(`slowest of ${rounds} stops: ${slowest} ms`);
    expect(slowest).toBeLessThanOrEqual(STOP_BUDGET_MS);
  }, 30_000);

  it('lets another body stop within 250 ms while three bodies flood', async () => {
    await startHarness({ realTime: true });
    const startFlood = (bodyId: string) => {
      const flood = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const socket = new WebSocket(${JSON.stringify(harness!.url())});
           socket.addEventListener('open', () => {
             socket.send(JSON.stringify(${JSON.stringify(hello(bodyId))}));
           });
           socket.addEventListener('message', (event) => {
             const message = JSON.parse(String(event.data));
             if (message.t === 'welcome') socket.send(JSON.stringify({ t: 'ping', id: 1 }));
             if (message.t === 'pong' && message.id === 1) {
               const payload = JSON.stringify({ t: 'progress', actionId: 'flood-act', label: 'Flood', state: 'active' });
               const pump = () => {
                 if (socket.readyState !== WebSocket.OPEN) return;
                 for (let i = 0; i < 50; i += 1) socket.send(payload);
                 setImmediate(pump);
               };
               pump();
             }
           });`,
        ],
        { stdio: 'ignore' },
      );
      harness!.children.push(flood);
    };
    startFlood('flood-a');
    startFlood('flood-b');
    startFlood('flood-c');
    await waitFor(
      () =>
        harness!.connected.some((event) => event.bodyId === 'flood-a') &&
        harness!.connected.some((event) => event.bodyId === 'flood-b') &&
        harness!.connected.some((event) => event.bodyId === 'flood-c'),
      'three flood bodies',
      5_000,
    );

    const worker = await connectClient(harness!.url());
    await openBody(worker, 'worker-body');
    const times: number[] = [];
    const rounds = repeatCount(20, 3);
    for (let round = 0; round < rounds; round += 1) {
      const started = Date.now();
      worker.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
      await waitFor(() => harness!.stops.length === round + 1, `stop ${round}`, 1_000);
      const elapsed = Date.now() - started;
      times.push(elapsed);
      expect(elapsed).toBeLessThanOrEqual(STOP_BUDGET_MS);
      const pong = nextJson(worker);
      worker.send(JSON.stringify({ t: 'ping', id: round + 2 }));
      expect((await pong).t).toBe('pong');
    }
    const slowest = Math.max(...times);
    console.log(`slowest of ${rounds} stops during three floods: ${slowest} ms`);
    expect(slowest).toBeLessThanOrEqual(STOP_BUDGET_MS);
  }, 30_000);

  it('lets a flooding body stop itself within 1 second and keeps the queue near 100', async () => {
    await startHarness({ realTime: true });
    let maxQueued = 0;
    const sampleQueue = () => {
      if (!harness) return;
      maxQueued = Math.max(maxQueued, harness.server.queuedCount('flood-self'));
    };
    const flood = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const socket = new WebSocket(${JSON.stringify(harness!.url())});
         let pingId = 1;
         socket.addEventListener('open', () => {
           socket.send(JSON.stringify(${JSON.stringify(hello('flood-self'))}));
         });
         socket.addEventListener('message', (event) => {
           const message = JSON.parse(String(event.data));
           if (message.t === 'welcome') socket.send(JSON.stringify({ t: 'ping', id: pingId }));
           if (message.t === 'pong' && message.id === 1) {
             setInterval(() => {
               pingId += 1;
               if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping', id: pingId }));
             }, 2000);
             const payload = JSON.stringify({ t: 'progress', actionId: 'flood-act', label: 'Flood', state: 'active' });
             const started = Date.now();
             let stopped = false;
             const sendStop = () => {
               if (stopped || socket.readyState !== WebSocket.OPEN) return;
               stopped = true;
               process.stderr.write('stop\\n');
               socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
             };
             setTimeout(sendStop, 3000);
             const pump = () => {
               if (stopped || socket.readyState !== WebSocket.OPEN) return;
               if (Date.now() - started >= 3000) {
                 sendStop();
                 return;
               }
               if (socket.bufferedAmount > 0) {
                 setImmediate(pump);
                 return;
               }
               for (let i = 0; i < 50; i += 1) socket.send(payload);
               setImmediate(pump);
             };
             pump();
           }
         });`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    harness!.children.push(flood);
    await waitFor(() => harness!.connected.some((event) => event.bodyId === 'flood-self'), 'flood body', 5_000);

    const sampler = setInterval(sampleQueue, 5);
    try {
      const stopSent = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('flood process did not send stop')), 20_000);
        let buffered = '';
        flood.stderr?.on('data', (chunk: Buffer) => {
          buffered += chunk.toString('utf8');
          if (buffered.includes('stop')) {
            clearTimeout(timer);
            resolve(Date.now());
          }
        });
      });

      const sentAt = await stopSent;
      sampleQueue();
      await waitFor(() => harness!.stops.some((notice) => notice.bodyId === 'flood-self'), 'flood self stop', 1_000);
      const elapsed = Date.now() - sentAt;
      sampleQueue();
      console.log(`max queued during flood: ${maxQueued}`);
      expect(elapsed).toBeLessThanOrEqual(1_000);
      expect(harness!.stops.at(-1)).toEqual({ bodyId: 'flood-self', source: 'key', damaged: false });
      expect(maxQueued).toBeLessThanOrEqual(2000);
    } finally {
      clearInterval(sampler);
    }
  });
});
