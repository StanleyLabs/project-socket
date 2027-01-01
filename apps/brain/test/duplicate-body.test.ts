import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeBrainToBody, type BrainToBody, type Capability } from 'protocol';
import { createBrainClock, type BrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import type { BrainEventMap } from '../src/events/events.ts';
import { openActionLog, type ActionLog } from '../src/log/action-log.ts';
import {
  CLOSE_FORCE_MS,
  DUPLICATE_PING_WAIT_MS,
  startBodyServer,
  type BodyServer,
  type ServerTimers,
  type TimerHandle,
} from '../src/server/server.ts';

const BRAIN_NUMBER = 1;
const CAPABILITY: Capability = {
  name: 'sim.echo',
  description: 'Echo the arguments',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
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
  timers: FakeTimers;
  bus: EventBus;
  connected: BrainEventMap['bodyConnected'][];
  disconnected: BrainEventMap['bodyDisconnected'][];
  server: BodyServer;
  sockets: Array<WebSocket | Socket>;
  advance(ms: number): void;
  url(): string;
};

let harness: Harness | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hello(bodyId = 'body-1') {
  return { t: 'hello' as const, protocolVersion: 1, bodyId, kind: 'sim' as const, capabilities: [CAPABILITY] };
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
  expect((await pong).t).toBe('pong');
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

async function claim(socket: WebSocket, bodyId: string): Promise<'welcome' | 'refused'> {
  const closed = expectClosed(socket).then(() => 'refused' as const);
  const welcomed = nextJson(socket).then((message) => {
    if (message.t !== 'welcome') throw new Error(`Expected welcome, got ${message.t}`);
    return 'welcome' as const;
  });
  socket.send(JSON.stringify(hello(bodyId)));
  return Promise.race([welcomed, closed]);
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
  nextFrame(): Promise<{ opcode: number; payload: Buffer }>;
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
      const text = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 4);
      resolve(text);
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

  return {
    socket,
    sendText(text) {
      socket.write(maskFrame(1, Buffer.from(text, 'utf8')));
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

async function startHarness(): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'socket-duplicate-'));
  const folder = openDataFolder(dir);
  const fake = createFakeClock();
  const log = openActionLog(folder, fake.clock);
  const timers = createFakeTimers();
  const bus = createEventBus({ onError() {} });
  const connected: BrainEventMap['bodyConnected'][] = [];
  const disconnected: BrainEventMap['bodyDisconnected'][] = [];
  bus.subscribe('bodyConnected', (event) => {
    connected.push(JSON.parse(JSON.stringify(event)) as BrainEventMap['bodyConnected']);
  });
  bus.subscribe('bodyDisconnected', (event) => {
    disconnected.push({ bodyId: event.bodyId });
  });
  const server = await startBodyServer({
    port: 0,
    brainNumber: folder.brainNumber,
    clock: fake.clock,
    timers,
    log,
    bus,
    onError() {},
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

beforeEach(async () => {
  await startHarness();
});

afterEach(async () => {
  await stopHarness();
});

describe('duplicate bodies', () => {
  it('uses a 1 second wait for the first body to answer a WebSocket ping', () => {
    expect(DUPLICATE_PING_WAIT_MS).toBe(1_000);
  });

  it('keeps the first body, refuses the second with a clear reason, and logs duplicate_body', async () => {
    const first = await connectClient(harness!.url());
    await openBody(first, 'shared');
    const second = await connectClient(harness!.url());
    const closed = expectClosed(second);
    second.send(JSON.stringify(hello('shared')));
    const result = await closed;
    expect(result.reason.toLowerCase()).toMatch(/already|duplicate|in use/);
    expect(first.readyState).toBe(WebSocket.OPEN);
    const pong = nextJson(first);
    first.send(JSON.stringify({ t: 'ping', id: 2 }));
    expect((await pong).t).toBe('pong');
    const logged = harness!.log.entries().filter((entry) => entry.kind === 'duplicate_body');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.bodyId).toBe('shared');
    expect(harness!.connected).toHaveLength(1);
  });

  it('lets a live first body answer the WebSocket ping and stay connected', async () => {
    const first = await connectClient(harness!.url());
    await openBody(first, 'live');
    const second = await connectClient(harness!.url());
    second.send(JSON.stringify(hello('live')));
    await expectClosed(second);
    await sleep(40);
    harness!.advance(DUPLICATE_PING_WAIT_MS);
    await sleep(40);
    expect(first.readyState).toBe(WebSocket.OPEN);
    const pong = nextJson(first);
    first.send(JSON.stringify({ t: 'ping', id: 3 }));
    expect((await pong).t).toBe('pong');
    expect(harness!.disconnected).toEqual([]);
  });

  it('drops a silent first connection so the next try succeeds, and still refuses the second', async () => {
    const first = await rawConnect(harness!.server.port);
    first.sendText(JSON.stringify(hello('dead')));
    const welcome = await first.nextFrame();
    expect(welcome.opcode).toBe(1);
    expect(JSON.parse(welcome.payload.toString('utf8'))).toEqual({ t: 'welcome', brainNumber: BRAIN_NUMBER });

    const second = await connectClient(harness!.url());
    const secondClosed = expectClosed(second);
    second.send(JSON.stringify(hello('dead')));
    const refused = await secondClosed;
    expect(refused.reason.length).toBeGreaterThan(0);

    const ping = await first.nextFrame();
    expect(ping.opcode).toBe(9);
    harness!.advance(DUPLICATE_PING_WAIT_MS);
    harness!.advance(CLOSE_FORCE_MS);
    await first.closed;

    const third = await connectClient(harness!.url());
    await openBody(third, 'dead');
    expect(third.readyState).toBe(WebSocket.OPEN);
    expect(harness!.connected.map((event) => event.bodyId)).toEqual(['dead']);
  });

  it('lets only one of two simultaneous claims win', async () => {
    const left = await connectClient(harness!.url());
    const right = await connectClient(harness!.url());
    const outcomes = await Promise.all([claim(left, 'race'), claim(right, 'race')]);
    expect(outcomes.filter((outcome) => outcome === 'welcome')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'refused')).toHaveLength(1);
    const winner = outcomes[0] === 'welcome' ? left : right;
    const pong = nextJson(winner);
    winner.send(JSON.stringify({ t: 'ping', id: 1 }));
    expect((await pong).t).toBe('pong');
    await waitFor(() => harness!.connected.length === 1, 'one winner');
    expect(harness!.connected[0]?.bodyId).toBe('race');
  });

  it('lets a retrying second body in within 2 seconds when the first is silent, with no listener warning', async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      const first = await rawConnect(harness!.server.port);
      first.sendText(JSON.stringify(hello('retry-dead')));
      const welcome = await first.nextFrame();
      expect(welcome.opcode).toBe(1);

      let entered = false;
      let elapsed = 0;
      while (elapsed < 2_000) {
        const candidate = await connectClient(harness!.url());
        const outcome = await claim(candidate, 'retry-dead');
        if (outcome === 'welcome') {
          const pong = nextJson(candidate);
          candidate.send(JSON.stringify({ t: 'ping', id: 1 }));
          expect((await pong).t).toBe('pong');
          entered = true;
          break;
        }
        harness!.advance(400);
        elapsed += 400;
      }
      expect(entered).toBe(true);
      expect(warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning')).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('frees the bodyId at once when the first connection closes before open', async () => {
    const first = await connectClient(harness!.url());
    await handshake(first, 'early');
    first.close();
    await expectClosed(first);
    await sleep(40);

    const second = await connectClient(harness!.url());
    await openBody(second, 'early');
    expect(second.readyState).toBe(WebSocket.OPEN);
    expect(harness!.connected.map((event) => event.bodyId)).toEqual(['early']);
    expect(harness!.log.entries().filter((entry) => entry.kind === 'duplicate_body')).toEqual([]);
  });
});
