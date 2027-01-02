import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeBrainToBody, type BrainToBody, type Capability } from 'protocol';
import { createBrainClock, type BrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import type { BrainEventMap } from '../src/events/events.ts';
import { openActionLog, type ActionLog, type LogEntry, type NewLogEntry } from '../src/log/action-log.ts';
import {
  CLOSE_FORCE_MS,
  HANDSHAKE_LOG_LIMIT,
  HANDSHAKE_LOG_WINDOW_MS,
  HELLO_TIMEOUT_MS,
  LIVENESS_TIMEOUT_MS,
  MAX_PENDING_DISCONNECTS,
  MAX_WS_PAYLOAD_BYTES,
  PING_TIMEOUT_MS,
  startBodyServer,
  type BodyLog,
  type BodyServer,
  type ServerTimers,
  type TimerHandle,
} from '../src/server/server.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

const SECRET = 'hunter2-secret-handshake';
const BRAIN_NUMBER = 1;
const CAPABILITY: Capability = {
  name: 'sim.echo',
  description: 'Echo the arguments',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
};

const serverSrc = pathToFileURL(fileURLToPath(new URL('../src/server/server.ts', import.meta.url))).href;
const clockSrc = pathToFileURL(fileURLToPath(new URL('../src/clock.ts', import.meta.url))).href;
const busSrc = pathToFileURL(fileURLToPath(new URL('../src/events/bus.ts', import.meta.url))).href;

type FakeTimers = ServerTimers & {
  advance(ms: number): void;
  pendingCount(): number;
};

type Harness = {
  dir: string;
  folder: DataFolder;
  log: ActionLog;
  clock: BrainClock;
  timers: FakeTimers;
  bus: EventBus;
  errors: unknown[];
  connected: BrainEventMap['bodyConnected'][];
  disconnected: BrainEventMap['bodyDisconnected'][];
  server: BodyServer;
  sockets: Array<WebSocket | Socket>;
  advance(ms: number): void;
  url(): string;
};

let harness: Harness | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hello(bodyId = 'body-1', protocolVersion = 1) {
  return { t: 'hello' as const, protocolVersion, bodyId, kind: 'sim' as const, capabilities: [CAPABILITY] };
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

async function connectClient(url: string, init?: { headers?: Record<string, string> }): Promise<WebSocket> {
  const socket = init ? new WebSocket(url, init) : new WebSocket(url);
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
  if (reply.t === 'pong') expect(reply.id).toBe(pingId);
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

function handshakeLogs(entries: LogEntry[]): LogEntry[] {
  return entries.filter((entry) =>
    entry.kind === 'bad_hello' || entry.kind === 'protocol_mismatch' || entry.kind === 'duplicate_body',
  );
}

async function startHarness(options?: { log?: BodyLog; failKinds?: Set<string> }): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'socket-handshake-'));
  const folder = openDataFolder(dir);
  const fake = createFakeClock();
  const log = openActionLog(folder, fake.clock);
  const timers = createFakeTimers();
  const errors: unknown[] = [];
  const bus = createEventBus({
    onError(error) {
      errors.push(error);
    },
  });
  const connected: BrainEventMap['bodyConnected'][] = [];
  const disconnected: BrainEventMap['bodyDisconnected'][] = [];
  bus.subscribe('bodyConnected', (event) => {
    connected.push(JSON.parse(JSON.stringify(event)) as BrainEventMap['bodyConnected']);
  });
  bus.subscribe('bodyDisconnected', (event) => {
    disconnected.push({ bodyId: event.bodyId });
  });
  const failKinds = options?.failKinds;
  const bodyLog =
    options?.log ??
    wrapLog(log, (entry) => {
      if (failKinds?.has(entry.kind)) throw new Error(`log write failed for ${entry.kind}`);
    });
  const server = await startBodyServer({
    port: 0,
    brainNumber: folder.brainNumber,
    clock: fake.clock,
    timers,
    log: bodyLog,
    bus,
    onError(error) {
      errors.push(error);
    },
    onUserStop() {},
    onResult() {},
    onHeld() {},
    onDisconnect() {},
  });
  const created: Harness = {
    dir,
    folder,
    log,
    clock: fake.clock,
    timers,
    bus,
    errors,
    connected,
    disconnected,
    server,
    sockets: [],
    advance(ms: number) {
      fake.advance(ms);
      timers.advance(ms);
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

function acceptKey(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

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
  headers: string;
  sendText(text: string): void;
  sendBinary(payload: Buffer): void;
  nextFrame(): Promise<{ opcode: number; payload: Buffer }>;
  closed: Promise<void>;
};

async function rawConnect(port: number, extraHeaders: string[] = []): Promise<RawClient> {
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
      ...extraHeaders,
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
      const text = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 4);
      resolve(text);
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });

  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  const waiters: Array<(frame: { opcode: number; payload: Buffer }) => void> = [];
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
  });

  const push = (frame: { opcode: number; payload: Buffer }) => {
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else frames.push(frame);
  };

  const readFrames = () => {
    while (buffer.length >= 2) {
      const opcode = buffer[0]! & 0x0f;
      const masked = (buffer[1]! & 0x80) !== 0;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLength = masked ? 4 : 0;
      if (buffer.length < offset + maskLength + length) return;
      let payload = buffer.subarray(offset + maskLength, offset + maskLength + length);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!));
      }
      buffer = buffer.subarray(offset + maskLength + length);
      push({ opcode, payload });
    }
  };

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    readFrames();
  });
  readFrames();

  if (!headers.startsWith('HTTP/1.1 101')) {
    socket.destroy();
    throw new Error(`Upgrade failed: ${headers.split('\r\n')[0]}`);
  }
  expect(headers.toLowerCase()).toContain(`sec-websocket-accept: ${acceptKey(key).toLowerCase()}`);

  return {
    socket,
    headers,
    sendText(text) {
      socket.write(maskFrame(1, Buffer.from(text, 'utf8')));
    },
    sendBinary(payload) {
      socket.write(maskFrame(2, payload));
    },
    nextFrame() {
      const ready = frames.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for a raw frame')), 10_000);
        waiters.push((frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
      });
    },
    closed,
  };
}

beforeEach(async () => {
  await startHarness();
});

afterEach(async () => {
  await stopHarness();
});

describe('handshake constants', () => {
  it('uses the timeouts and limits from the plan', () => {
    expect(HELLO_TIMEOUT_MS).toBe(5_000);
    expect(PING_TIMEOUT_MS).toBe(5_000);
    expect(LIVENESS_TIMEOUT_MS).toBe(5_000);
    expect(CLOSE_FORCE_MS).toBe(1_000);
    expect(MAX_WS_PAYLOAD_BYTES).toBe(1024 * 1024);
    expect(HANDSHAKE_LOG_LIMIT).toBe(10);
    expect(HANDSHAKE_LOG_WINDOW_MS).toBe(60_000);
    expect(MAX_PENDING_DISCONNECTS).toBe(100);
  });
});

describe('listen and upgrade', () => {
  it('listens on 127.0.0.1 and takes a free port', () => {
    expect(harness!.server.port).toBeGreaterThan(0);
    expect(harness!.server.host).toBe('127.0.0.1');
  });

  it('refuses a connection that sends an Origin header, before the WebSocket opens', async () => {
    const socket = new WebSocket(harness!.url(), { headers: { origin: 'http://evil.example' } });
    harness!.sockets.push(socket);
    const opened = onceEvent(socket, 'open').then(() => 'open' as const);
    const failed = Promise.race([onceEvent(socket, 'error'), onceEvent(socket, 'close')]).then(() => 'refused' as const);
    await expect(Promise.race([opened, failed])).resolves.toBe('refused');
    expect(socket.readyState).not.toBe(WebSocket.OPEN);
    expect(harness!.connected).toEqual([]);
  });

  it('leaves message compression off', async () => {
    const raw = await rawConnect(harness!.server.port, ['Sec-WebSocket-Extensions: permessage-deflate']);
    expect(raw.headers.toLowerCase()).not.toContain('permessage-deflate');
    raw.socket.destroy();
  });
});

describe('hello, welcome, ping and pong', () => {
  it('opens a body only after its first ping, then logs and publishes bodyConnected', async () => {
    const socket = await connectClient(harness!.url());
    await handshake(socket);
    expect(harness!.connected).toEqual([]);
    expect(logKinds(harness!.log.entries(), 'body_connected')).toEqual([]);

    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 7 }));
    expect(await pong).toEqual({ t: 'pong', id: 7, brainTime: harness!.clock.now() });
    await waitFor(() => harness!.connected.length === 1, 'bodyConnected');
    expect(harness!.connected[0]).toEqual({
      bodyId: 'body-1',
      kind: 'sim',
      capabilities: [CAPABILITY],
    });
    const connected = logKinds(harness!.log.entries(), 'body_connected');
    expect(connected).toHaveLength(1);
    expect(connected[0]?.bodyId).toBe('body-1');
  });

  it.each([
    ['a ping', JSON.stringify({ t: 'ping', id: 1 })],
    ['a result', JSON.stringify({ t: 'result', actionId: 'act-1', ok: true })],
    ['plain text', 'not-json'],
    ['an empty object', '{}'],
  ])('closes the connection when the first message is %s', async (_label, payload) => {
    const socket = await connectClient(harness!.url());
    const closed = expectClosed(socket);
    socket.send(payload);
    const result = await closed;
    expect(result.reason.length).toBeGreaterThan(0);
    expect(harness!.connected).toEqual([]);
    const bad = logKinds(harness!.log.entries(), 'bad_hello');
    expect(bad).toHaveLength(1);
    expect(bad[0]?.detail ?? '').toMatch(/size=/);
    expect(JSON.stringify(bad)).not.toContain(payload);
  });

  it('logs a wrong protocol version without content and closes', async () => {
    const socket = await connectClient(harness!.url());
    const closed = expectClosed(socket);
    socket.send(JSON.stringify({ ...hello('body-1', 2), capabilities: [{ ...CAPABILITY, description: SECRET }] }));
    const result = await closed;
    expect(result.reason.length).toBeGreaterThan(0);
    const mismatch = logKinds(harness!.log.entries(), 'protocol_mismatch');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]?.bodyId).toBe('body-1');
    expect(JSON.stringify(harness!.log.entries())).not.toContain(SECRET);
    expect(harness!.connected).toEqual([]);
  });

  it('logs a bad hello with paths and size, never the content', async () => {
    const socket = await connectClient(harness!.url());
    const closed = expectClosed(socket);
    socket.send(JSON.stringify({ t: 'hello', protocolVersion: 1, bodyId: 'body-1', kind: 'sim', extra: SECRET }));
    await closed;
    const bad = logKinds(harness!.log.entries(), 'bad_hello');
    expect(bad).toHaveLength(1);
    expect(bad[0]?.detail ?? '').toMatch(/paths=/);
    expect(bad[0]?.detail ?? '').toMatch(/size=/);
    expect(JSON.stringify(harness!.log.entries())).not.toContain(SECRET);
  });

  it('closes a connection that never says hello', async () => {
    const socket = await connectClient(harness!.url());
    const closed = expectClosed(socket);
    harness!.advance(HELLO_TIMEOUT_MS);
    expect((await closed).reason.length).toBeGreaterThan(0);
  });

  it('closes a welcomed body that never pings', async () => {
    const socket = await connectClient(harness!.url());
    await handshake(socket);
    const closed = expectClosed(socket);
    harness!.advance(PING_TIMEOUT_MS);
    expect((await closed).reason.length).toBeGreaterThan(0);
    expect(harness!.connected).toEqual([]);
  });

  it('treats 5 seconds without a ping after open as livenessMissed', async () => {
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    const closed = expectClosed(socket);
    harness!.advance(LIVENESS_TIMEOUT_MS - 1);
    await sleep(30);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 2 }));
    expect((await pong).t).toBe('pong');
    harness!.advance(LIVENESS_TIMEOUT_MS);
    expect((await closed).reason.length).toBeGreaterThan(0);
    await waitFor(() => harness!.disconnected.length === 1, 'bodyDisconnected');
    expect(harness!.disconnected).toEqual([{ bodyId: 'body-1' }]);
  });
});

describe('messages after hello', () => {
  it('does not close on a second hello', async () => {
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    socket.send(JSON.stringify(hello()));
    await sleep(40);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 3 }));
    expect((await pong).t).toBe('pong');
  });

  it('ignores result, user_stop and progress for now', async () => {
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    socket.send(JSON.stringify({ t: 'result', actionId: 'act-1', ok: true }));
    socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
    socket.send(JSON.stringify({ t: 'progress', actionId: 'act-1', label: 'Working', state: 'active' }));
    await sleep(40);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 4 }));
    expect((await pong).t).toBe('pong');
  });
});

describe('close, identity and isolation', () => {
  it('sends a close reason and forces the socket shut after 1 second', async () => {
    const raw = await rawConnect(harness!.server.port);
    raw.sendText(JSON.stringify({ t: 'ping', id: 1 }));
    const frame = await raw.nextFrame();
    expect(frame.opcode).toBe(8);
    expect(frame.payload.subarray(2).toString('utf8').length).toBeGreaterThan(0);
    harness!.advance(CLOSE_FORCE_MS);
    await raw.closed;
  });

  it('never lets an old closed connection affect a newer one with the same bodyId', async () => {
    const first = await connectClient(harness!.url());
    await openBody(first);
    first.close();
    await expectClosed(first);

    let second: WebSocket | undefined;
    const started = Date.now();
    while (Date.now() - started < 2_000) {
      const candidate = await connectClient(harness!.url());
      const welcome = nextJson(candidate);
      candidate.send(JSON.stringify(hello('body-1')));
      try {
        const message = await Promise.race([
          welcome,
          expectClosed(candidate).then(() => {
            throw new Error('refused');
          }),
        ]);
        if (message.t === 'welcome') {
          second = candidate;
          break;
        }
      } catch {
        // The old bodyId can still be held until the first close finishes.
      }
    }
    expect(second).toBeDefined();
    const pongOpen = nextJson(second!);
    second!.send(JSON.stringify({ t: 'ping', id: 2 }));
    expect((await pongOpen).t).toBe('pong');
    await waitFor(() => harness!.connected.length === 2, 'second bodyConnected');

    harness!.advance(CLOSE_FORCE_MS);
    await sleep(40);
    expect(second!.readyState).toBe(WebSocket.OPEN);
    const pong = nextJson(second!);
    second!.send(JSON.stringify({ t: 'ping', id: 3 }));
    expect((await pong).t).toBe('pong');
    harness!.advance(LIVENESS_TIMEOUT_MS - 1);
    await sleep(40);
    expect(second!.readyState).toBe(WebSocket.OPEN);
    expect(harness!.disconnected.filter((event) => event.bodyId === 'body-1')).toHaveLength(1);
  });

  it('keeps other bodies working when one connection is bad', async () => {
    const good = await connectClient(harness!.url());
    await openBody(good, 'good-body');
    const bad = await connectClient(harness!.url());
    const closed = expectClosed(bad);
    bad.send('not-json');
    await closed;
    const pong = nextJson(good);
    good.send(JSON.stringify({ t: 'ping', id: 9 }));
    expect((await pong).t).toBe('pong');
    expect(good.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a message over 1 MB and a binary message', async () => {
    const oversized = await connectClient(harness!.url());
    const oversizedClosed = expectClosed(oversized);
    oversized.send('x'.repeat(MAX_WS_PAYLOAD_BYTES + 1));
    await oversizedClosed;

    const binary = await connectClient(harness!.url());
    await openBody(binary, 'body-bin');
    const binaryClosed = expectClosed(binary);
    binary.send(new Uint8Array([1, 2, 3, 4]));
    await binaryClosed;
  });
});

describe('log failure and rate limits', () => {
  it('still closes and refuses connections when log writes fail', async () => {
    await stopHarness();
    await startHarness({ failKinds: new Set(['bad_hello', 'protocol_mismatch', 'body_connected', 'body_disconnected']) });
    const refused = await connectClient(harness!.url());
    const refusedClosed = expectClosed(refused);
    refused.send('not-json');
    await refusedClosed;

    const socket = await connectClient(harness!.url());
    await handshake(socket);
    const pong = nextJson(socket);
    socket.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong).t).toBe('pong');
    expect(harness!.connected).toEqual([]);
    socket.close();
    await expectClosed(socket);
    expect(harness!.disconnected).toEqual([]);
    await harness!.server.close();
  });

  it('retries a failed body_disconnected write before the next log write, and reports overflow', async () => {
    await stopHarness();
    const fail = { disconnect: true };
    const dir = mkdtempSync(path.join(tmpdir(), 'socket-handshake-retry-'));
    const folder = openDataFolder(dir);
    const fake = createFakeClock();
    const log = openActionLog(folder, fake.clock);
    const timers = createFakeTimers();
    const errors: unknown[] = [];
    const bus = createEventBus({ onError() {} });
    const disconnected: string[] = [];
    bus.subscribe('bodyDisconnected', (event) => {
      disconnected.push(event.bodyId);
    });
    const server = await startBodyServer({
      port: 0,
      brainNumber: folder.brainNumber,
      clock: fake.clock,
      timers,
      log: wrapLog(log, (entry) => {
        if (fail.disconnect && entry.kind === 'body_disconnected') throw new Error('disconnect log failed');
      }),
      bus,
      onError(error) {
        errors.push(error);
      },
      onUserStop() {},
      onResult() {},
      onHeld() {},
      onDisconnect() {},
    });
    harness = {
      dir,
      folder,
      log,
      clock: fake.clock,
      timers,
      bus,
      errors,
      connected: [],
      disconnected: [],
      server,
      sockets: [],
      advance(ms) {
        fake.advance(ms);
        timers.advance(ms);
      },
      url() {
        return `ws://127.0.0.1:${server.port}`;
      },
    };

    const first = await connectClient(harness.url());
    first.send(JSON.stringify(hello('retry-body')));
    expect((await nextJson(first)).t).toBe('welcome');
    const pong = nextJson(first);
    first.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong).t).toBe('pong');
    first.close();
    await expectClosed(first);
    await sleep(40);
    expect(disconnected).toEqual([]);
    expect(logKinds(log.entries(), 'body_disconnected')).toEqual([]);

    fail.disconnect = false;
    const second = await connectClient(harness.url());
    second.send(JSON.stringify(hello('other-body')));
    expect((await nextJson(second)).t).toBe('welcome');
    const pong2 = nextJson(second);
    second.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong2).t).toBe('pong');
    await waitFor(() => disconnected.includes('retry-body'), 'retried bodyDisconnected');
    expect(logKinds(log.entries(), 'body_disconnected').some((entry) => entry.bodyId === 'retry-body')).toBe(true);

    fail.disconnect = true;
    const overflow: WebSocket[] = [];
    for (let index = 0; index < MAX_PENDING_DISCONNECTS + 1; index += 1) {
      const socket = await connectClient(harness.url());
      overflow.push(socket);
      const bodyId = `overflow-${index}`;
      socket.send(JSON.stringify(hello(bodyId)));
      expect((await nextJson(socket)).t).toBe('welcome');
      const reply = nextJson(socket);
      socket.send(JSON.stringify({ t: 'ping', id: 1 }));
      expect((await reply).t).toBe('pong');
    }
    for (const socket of overflow) {
      socket.close();
      await expectClosed(socket);
    }
    await waitFor(
      () => errors.some((error) => error instanceof Error && error.message === 'Too many unsaved body disconnects'),
      'pending disconnect overflow',
    );
    expect(disconnected.filter((bodyId) => bodyId.startsWith('overflow-'))).toEqual([]);
  });

  it('keeps connected, disconnected, connected in order after one disconnect failure and one reconnect failure', async () => {
    await stopHarness();
    const fail = { disconnects: 1, connect: false };
    const dir = mkdtempSync(path.join(tmpdir(), 'socket-handshake-order-'));
    const folder = openDataFolder(dir);
    const fake = createFakeClock();
    const log = openActionLog(folder, fake.clock);
    const timers = createFakeTimers();
    const bus = createEventBus({ onError() {} });
    const events: string[] = [];
    bus.subscribe('bodyConnected', (event) => {
      events.push(`connected:${event.bodyId}`);
    });
    bus.subscribe('bodyDisconnected', (event) => {
      events.push(`disconnected:${event.bodyId}`);
    });
    const server = await startBodyServer({
      port: 0,
      brainNumber: folder.brainNumber,
      clock: fake.clock,
      timers,
      log: wrapLog(log, (entry) => {
        if (entry.kind === 'body_disconnected' && fail.disconnects > 0) {
          fail.disconnects -= 1;
          throw new Error('disconnect log failed');
        }
        if (entry.kind === 'body_connected' && fail.connect) {
          fail.connect = false;
          throw new Error('reconnect log failed');
        }
      }),
      bus,
      onError() {},
      onUserStop() {},
      onResult() {},
      onHeld() {},
      onDisconnect() {},
    });
    harness = {
      dir,
      folder,
      log,
      clock: fake.clock,
      timers,
      bus,
      errors: [],
      connected: [],
      disconnected: [],
      server,
      sockets: [],
      advance(ms) {
        fake.advance(ms);
        timers.advance(ms);
      },
      url() {
        return `ws://127.0.0.1:${server.port}`;
      },
    };

    const first = await connectClient(harness.url());
    first.send(JSON.stringify(hello('order-body')));
    expect((await nextJson(first)).t).toBe('welcome');
    const pong = nextJson(first);
    first.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong).t).toBe('pong');
    await waitFor(() => events.includes('connected:order-body'), 'first connected');

    first.close();
    await expectClosed(first);
    await sleep(40);
    expect(events).toEqual(['connected:order-body']);

    fail.connect = true;
    const second = await connectClient(harness.url());
    second.send(JSON.stringify(hello('order-body')));
    expect((await nextJson(second)).t).toBe('welcome');
    const pong2 = nextJson(second);
    second.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong2).t).toBe('pong');
    await sleep(40);
    expect(events.filter((event) => event.startsWith('connected:'))).toEqual(['connected:order-body']);

    const pong3 = nextJson(second);
    second.send(JSON.stringify({ t: 'ping', id: 2 }));
    expect((await pong3).t).toBe('pong');
    await waitFor(() => events.length === 3, 'connected, disconnected, connected');
    expect(events).toEqual(['connected:order-body', 'disconnected:order-body', 'connected:order-body']);
  });

  it('writes at most 10 handshake refusal logs a minute, then records how many were skipped', async () => {
    for (let index = 0; index < HANDSHAKE_LOG_LIMIT + 2; index += 1) {
      const socket = await connectClient(harness!.url());
      const closed = expectClosed(socket);
      socket.send('not-json');
      await closed;
    }
    expect(handshakeLogs(harness!.log.entries())).toHaveLength(HANDSHAKE_LOG_LIMIT);

    harness!.advance(HANDSHAKE_LOG_WINDOW_MS);
    const socket = await connectClient(harness!.url());
    const closed = expectClosed(socket);
    socket.send('still-not-json');
    await closed;
    const logs = handshakeLogs(harness!.log.entries());
    expect(logs).toHaveLength(HANDSHAKE_LOG_LIMIT + 1);
    expect(logs.at(-1)?.detail ?? '').toMatch(/skipped=2/);
  });
});

describe('incomplete requests', () => {
  it('drops a connection that has not finished its WebSocket request within 5 seconds', async () => {
    const before = harness!.timers.pendingCount();
    const socket = createConnection({ host: '127.0.0.1', port: harness!.server.port });
    harness!.sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    await waitFor(() => harness!.timers.pendingCount() > before, 'request timer');
    const closed = new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
    });
    harness!.advance(5_000);
    await Promise.race([
      closed,
      sleep(500).then(() => {
        throw new Error('half-open request was not dropped');
      }),
    ]);
  });

  it('lets close() finish within 2 seconds when a TCP connection sent only half a request', async () => {
    const socket = createConnection({ host: '127.0.0.1', port: harness!.server.port });
    harness!.sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    await sleep(40);
    const finished = harness!.server.close().then(() => 'closed' as const);
    const timedOut = sleep(2_000).then(() => 'timeout' as const);
    await expect(Promise.race([finished, timedOut])).resolves.toBe('closed');
  });
});

describe('shutdown and leftovers', () => {
  it('leaves nothing behind after 100 quick connects and disconnects', async () => {
    const count = repeatCount(100, 10);
    const sockets: WebSocket[] = [];
    for (let index = 0; index < count; index += 1) {
      const socket = await connectClient(harness!.url());
      sockets.push(socket);
      await openBody(socket, `body-${index}`);
      socket.close();
      await expectClosed(socket);
    }
    await waitFor(() => harness!.disconnected.length === count, `${count} disconnects`);
    expect(sockets.every((socket) => socket.readyState === WebSocket.CLOSED)).toBe(true);
    expect(harness!.connected).toHaveLength(count);
    expect(harness!.disconnected).toHaveLength(count);
    expect(harness!.timers.pendingCount()).toBe(0);

    const reused = await connectClient(harness!.url());
    await openBody(reused, 'body-0');
    expect(reused.readyState).toBe(WebSocket.OPEN);
    expect(harness!.log.entries().filter((entry) => entry.kind === 'duplicate_body')).toEqual([]);
  }, 30_000);

  it('stops listening, closes every body, clears every timer and lets the process exit', async () => {
    const socket = await connectClient(harness!.url());
    await openBody(socket);
    const closed = expectClosed(socket);
    await harness!.server.close();
    await closed;
    expect(harness!.timers.pendingCount()).toBe(0);
    await expect(connectClient(harness!.url())).rejects.toThrow();

    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { createBrainClock } from ${JSON.stringify(clockSrc)};
         import { createEventBus } from ${JSON.stringify(busSrc)};
         import { startBodyServer } from ${JSON.stringify(serverSrc)};
         const clock = createBrainClock();
         const bus = createEventBus({ onError() {} });
         const server = await startBodyServer({
           port: 0,
           brainNumber: 1,
           clock,
           timers: { setTimeout, clearTimeout },
           log: { append() { return {}; } },
           bus,
           onError() {},
           onUserStop() {},
           onResult() {},
           onHeld() {},
           onDisconnect() {},
         });
         await server.close();
         bus.close();`,
      ],
      { stdio: 'ignore' },
    );
    const timer = setTimeout(() => child.kill(), 3_000);
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', (exitCode) => resolve(exitCode));
    });
    clearTimeout(timer);
    expect(code).toBe(0);
  });
});
