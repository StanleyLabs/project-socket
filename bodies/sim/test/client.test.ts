import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startBrain, type Brain } from '../../../apps/brain/src/brain.ts';
import { BRAIN_NUMBER_FILE } from '../src/brain-number.ts';
import { assertLocalBrainUrl, startSimClient, type SimClient } from '../src/client.ts';

const BODY_ID = 'sim-1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let temps: string[] = [];
let brains: Brain[] = [];
let clients: SimClient[] = [];
let servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const client of clients) {
    try {
      await client.close();
    } catch {
      // A failed close must not hide the test error.
    }
  }
  clients = [];
  for (const brain of brains) {
    try {
      await brain.close();
    } catch {
      // Already closed.
    }
  }
  brains = [];
  for (const server of servers) {
    try {
      await server.close();
    } catch {
      // Already closed.
    }
  }
  servers = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function tempDir(prefix = 'sim-client-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, label: string, ms = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startTestBrain(dir = tempDir('brain-')): Promise<Brain> {
  const brain = await startBrain({ dataDir: dir, port: 0 });
  brains.push(brain);
  return brain;
}

function startClient(options: {
  url: string;
  stateDir?: string;
  bodyId?: string;
  printed?: string[];
  onPrint?: (line: string) => void;
  switches?: Parameters<typeof startSimClient>[0]['switches'];
  monoMs?: () => number;
}): SimClient {
  const printed = options.printed ?? [];
  const client = startSimClient({
    url: options.url,
    bodyId: options.bodyId ?? BODY_ID,
    stateDir: options.stateDir ?? tempDir(),
    print(line) {
      printed.push(line);
      options.onPrint?.(line);
    },
    ...(options.switches !== undefined ? { switches: options.switches } : {}),
    ...(options.monoMs !== undefined ? { monoMs: options.monoMs } : {}),
  });
  clients.push(client);
  return client;
}

type FakeBrain = {
  url: string;
  received: string[];
  send(text: string): void;
  sendOn(index: number, text: string): void;
  sendBinary(bytes: Uint8Array): void;
  closeSocket(): void;
  pause(): void;
  resume(): void;
  stopPong(): void;
  releaseWelcome(): void;
  close: () => Promise<void>;
};

function acceptKey(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

function encodeFrame(payload: Buffer, opcode: number): Buffer {
  const length = payload.length;
  if (length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload]);
  }
  if (length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]!;
    const second = buffer[offset + 1]!;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      header = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (offset + header + maskLen + length > buffer.length) break;
    let payload = buffer.subarray(offset + header + maskLen, offset + header + maskLen + length);
    if (masked) {
      const mask = buffer.subarray(offset + header, offset + header + 4);
      payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!));
    }
    frames.push({ opcode, payload });
    offset += header + maskLen + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

async function startFakeBrain(options?: {
  silent?: boolean;
  welcome?: boolean;
  holdWelcome?: boolean;
  pong?: boolean;
  brainNumber?: number;
  onMessage?: (text: string, fake: FakeBrain) => void;
}): Promise<FakeBrain> {
  const sockets = new Set<Socket>();
  const history: Socket[] = [];
  let live: Socket | undefined;
  let pending = Buffer.alloc(0);
  let pong = options?.pong !== false;
  let holdWelcome = options?.holdWelcome === true;
  const received: string[] = [];
  const sendWelcome = () => {
    fake.send(JSON.stringify({ t: 'welcome', brainNumber: options?.brainNumber ?? 1 }));
  };
  const fake: FakeBrain = {
    url: '',
    received,
    send(text) {
      live?.write(encodeFrame(Buffer.from(text, 'utf8'), 1));
    },
    sendOn(index: number, text: string) {
      history[index]?.write(encodeFrame(Buffer.from(text, 'utf8'), 1));
    },
    sendBinary(bytes) {
      live?.write(encodeFrame(Buffer.from(bytes), 2));
    },
    closeSocket() {
      live?.end();
    },
    pause() {
      live?.pause();
    },
    resume() {
      live?.resume();
    },
    stopPong() {
      pong = false;
    },
    releaseWelcome() {
      holdWelcome = false;
      sendWelcome();
    },
    close: async () => {},
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let upgraded = false;
    let http = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (!upgraded) {
        http = Buffer.concat([http, chunk]);
        const text = http.toString('utf8');
        const end = text.indexOf('\r\n\r\n');
        if (end === -1) return;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(text)?.[1]?.trim();
        if (!key) {
          socket.end();
          return;
        }
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
        );
        upgraded = true;
        live = socket;
        history.push(socket);
        const leftover = http.subarray(end + 4);
        if (leftover.length > 0) socket.emit('data', leftover);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      const decoded = decodeFrames(pending);
      pending = Buffer.from(decoded.rest);
      for (const frame of decoded.frames) {
        if (frame.opcode === 8) {
          socket.end();
          continue;
        }
        if (frame.opcode !== 1) continue;
        const text = frame.payload.toString('utf8');
        received.push(text);
        options?.onMessage?.(text, fake);
        if (options?.silent) continue;
        let message: { t?: string; id?: number };
        try {
          message = JSON.parse(text) as { t?: string; id?: number };
        } catch {
          continue;
        }
        if (message.t === 'hello' && options?.welcome !== false && !holdWelcome) {
          sendWelcome();
        }
        if (message.t === 'ping' && pong) {
          fake.send(JSON.stringify({ t: 'pong', id: message.id, brainTime: Date.now() }));
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  fake.url = `ws://127.0.0.1:${port}`;
  fake.close = () =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  servers.push(fake);
  return fake;
}

describe('sim client', () => {
  it('accepts only a 127.0.0.1 brain URL', () => {
    expect(() => assertLocalBrainUrl('ws://127.0.0.1:9')).not.toThrow();
    expect(() => assertLocalBrainUrl('ws://localhost:9')).toThrow(/127\.0\.0\.1/);
    expect(() => assertLocalBrainUrl('ws://192.168.0.2:9')).toThrow(/127\.0\.0\.1/);
  });

  it('connects to the real brain, says hello, checks welcome, and pings', async () => {
    const brain = await startTestBrain();
    const printed: string[] = [];
    const connected: string[] = [];
    brain.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    startClient({ url: `ws://127.0.0.1:${brain.port}`, printed });
    await waitFor(() => connected.includes(BODY_ID), 'body connected');
    expect(printed.some((line) => /connect/i.test(line))).toBe(true);
    expect(printed.join('\n')).not.toMatch(/never-print|args/i);
  });

  it('refuses an act before this connection has a clock measurement', async () => {
    const fake = await startFakeBrain({ pong: false });
    startClient({ url: fake.url });
    await waitFor(() => fake.received.some((text) => text.includes('"hello"')), 'hello');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'early-1',
        capability: 'sim.echo',
        args: { text: 'nope' },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await waitFor(() => fake.received.some((text) => text.includes('clock not measured')), 'clock refusal');
    const result = fake.received.map((text) => JSON.parse(text) as { t: string; code?: string; detail?: string }).find((item) => item.t === 'result');
    expect(result).toMatchObject({ t: 'result', ok: false, code: 'error', detail: 'clock not measured' });
  });

  it('refuses an act when the clock measurement is over 15 seconds old', async () => {
    let mono = 0;
    const fake = await startFakeBrain();
    startClient({ url: fake.url, monoMs: () => mono });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping sent');
    await sleep(30);
    mono = 15_001;
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'stale-1',
        capability: 'sim.echo',
        args: { text: 'late' },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await waitFor(() => fake.received.some((text) => text.includes('clock not measured')), 'stale clock');
  });

  it('runs an echo on the real brain and returns the result', async () => {
    const brain = await startTestBrain();
    const connected: string[] = [];
    brain.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    startClient({ url: `ws://127.0.0.1:${brain.port}` });
    await waitFor(() => connected.includes(BODY_ID), 'body connected');
    const runId = brain.startRun();
    const outcome = await brain.request(runId, BODY_ID, 'sim.echo', { text: 'hello' }, Date.now() + 10_000).outcome;
    expect(outcome).toMatchObject({ outcome: 'succeeded' });
  });

  it('stops itself on a malformed stop', async () => {
    const fake = await startFakeBrain();
    const printed: string[] = [];
    startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'first ping');
    fake.send('{not a stop');
    fake.send('{"t":"stop"}');
    await waitFor(() => printed.some((line) => /stop/i.test(line)), 'stop printed');
  });

  it('stops the executor before sending a local user_stop', async () => {
    const brain = await startTestBrain();
    const connected: string[] = [];
    const finished: string[] = [];
    brain.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    brain.subscribe('actionFinished', (event) => {
      finished.push(event.outcome);
    });
    const client = startClient({ url: `ws://127.0.0.1:${brain.port}` });
    await waitFor(() => connected.includes(BODY_ID), 'body connected');
    const runId = brain.startRun();
    const pending = brain.request(runId, BODY_ID, 'sim.wait', { ms: 5_000 }, Date.now() + 10_000);
    await sleep(50);
    client.userStop('key');
    const outcome = await pending.outcome;
    expect(outcome.outcome).toBe('stopped');
    await waitFor(() => finished.includes('stopped'), 'stopped event');
  });

  it('gives up and reconnects if the socket does not open within 5 seconds', async () => {
    const printed: string[] = [];
    startClient({ url: 'ws://127.0.0.1:1', printed });
    await waitFor(() => printed.filter((line) => /disconnect|reconnect|connect/i.test(line)).length >= 2, 'retry after closed port', 12_000);
  }, 15_000);

  it('gives up and reconnects if a server accepts the connection and stays silent', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    servers.push({
      close: () =>
        new Promise((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        }),
    });
    const printed: string[] = [];
    const started = Date.now();
    startClient({ url: `ws://127.0.0.1:${port}`, printed });
    await waitFor(() => printed.some((line) => /disconnect/i.test(line)), 'silent accept timeout', 8_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
  }, 12_000);

  it('gives up and reconnects if welcome does not arrive within 5 seconds', async () => {
    const fake = await startFakeBrain({ silent: true });
    const printed: string[] = [];
    startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"hello"')), 'hello');
    await waitFor(() => printed.filter((line) => /disconnect/i.test(line)).length >= 1, 'welcome timeout', 8_000);
  }, 12_000);

  it('gives up and reconnects if the first pong does not arrive within 5 seconds', async () => {
    const fake = await startFakeBrain({ pong: false });
    const printed: string[] = [];
    startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    await waitFor(() => printed.filter((line) => /disconnect/i.test(line)).length >= 1, 'pong timeout', 8_000);
  }, 12_000);

  it('pings every 2 seconds after the first pong', async () => {
    const fake = await startFakeBrain();
    startClient({ url: fake.url });
    await waitFor(() => fake.received.filter((text) => text.includes('"ping"')).length >= 1, 'first ping');
    await waitFor(() => fake.received.filter((text) => text.includes('"ping"')).length >= 2, 'second ping', 4_000);
  });

  it('disconnects if a later pong is missing for 5 seconds', async () => {
    const fake = await startFakeBrain();
    const printed: string[] = [];
    startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'first ping');
    await sleep(30);
    fake.stopPong();
    await waitFor(() => printed.some((line) => /disconnect/i.test(line)), 'later pong timeout', 8_000);
  }, 12_000);

  it('aborts running work when the connection drops', async () => {
    const brain = await startTestBrain();
    const connected: string[] = [];
    brain.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    const client = startClient({ url: `ws://127.0.0.1:${brain.port}` });
    await waitFor(() => connected.includes(BODY_ID), 'body connected');
    const runId = brain.startRun();
    const pending = brain.request(runId, BODY_ID, 'sim.wait', { ms: 5_000 }, Date.now() + 10_000);
    await sleep(50);
    client.dropConnection();
    const outcome = await pending.outcome;
    expect(outcome.outcome).not.toBe('succeeded');
  });

  it('reconnects after about 250 ms, then doubles the wait', async () => {
    const drops: number[] = [];
    startClient({
      url: 'ws://127.0.0.1:1',
      onPrint(line) {
        if (/disconnect/i.test(line)) drops.push(Date.now());
      },
    });
    await waitFor(() => drops.length >= 3, 'three disconnects', 8_000);
    expect(drops[1]! - drops[0]!).toBeGreaterThanOrEqual(240);
    expect(drops[2]! - drops[1]!).toBeGreaterThanOrEqual(480);
  }, 12_000);

  it('holds progress while the socket is backed up and still sends a result', async () => {
    const fake = await startFakeBrain();
    startClient({ url: fake.url, switches: { abortEndMs: 2_000 } });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'hold-wait',
        capability: 'sim.wait',
        args: { ms: 8_000 },
        expiresAt: Date.now() + 15_000,
      }),
    );
    await waitFor(() => fake.received.some((text) => text.includes('"hold-wait"') && text.includes('"progress"')), 'wait progress');
    fake.pause();
    const sendEcho = (index: number) => {
      fake.send(
        JSON.stringify({
          t: 'act',
          actionId: `flood-${index}`,
          capability: 'sim.echo',
          args: { text: 'x'.repeat(500) },
          expiresAt: Date.now() + 15_000,
        }),
      );
    };
    for (let index = 0; index < 20_000; index += 1) sendEcho(index);
    fake.send(JSON.stringify({ t: 'stop', reason: 'hold' }));
    for (let index = 20_000; index < 25_000; index += 1) sendEcho(index);
    await sleep(50);
    fake.resume();
    await waitFor(
      () => fake.received.some((text) => text.includes('"hold-wait"') && text.includes('"failed"')),
      'held progress',
      5_000,
    );
    const progressAt = fake.received.findIndex((text) => text.includes('"hold-wait"') && text.includes('"failed"'));
    const lastFlood = fake.received.findLastIndex((text) => text.includes('"flood-') && text.includes('"result"'));
    expect(lastFlood).toBeGreaterThan(-1);
    expect(progressAt).toBeGreaterThan(lastFlood);
    expect(fake.received.some((text) => text.includes('"flood-') && text.includes('"result"'))).toBe(true);
  }, 15_000);

  it('lets a user_stop or last result leave for up to 100 ms before closing', async () => {
    const fake = await startFakeBrain();
    const client = startClient({ url: fake.url });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'exit-wait',
        capability: 'sim.wait',
        args: { ms: 8_000 },
        expiresAt: Date.now() + 15_000,
      }),
    );
    await sleep(30);
    fake.pause();
    for (let index = 0; index < 3_000; index += 1) {
      fake.send(
        JSON.stringify({
          t: 'act',
          actionId: `exit-flood-${index}`,
          capability: 'sim.echo',
          args: { text: 'x'.repeat(500) },
          expiresAt: Date.now() + 15_000,
        }),
      );
    }
    client.userStop('key');
    const started = Date.now();
    await client.close();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(500);
    fake.resume();
    await waitFor(() => fake.received.some((text) => text.includes('"user_stop"')), 'user_stop left', 2_000);
    clients = clients.filter((item) => item !== client);
  }, 15_000);

  it('retries a lower brain number with the normal delay and prints the reason once', async () => {
    const stateDir = tempDir();
    writeFileSync(path.join(stateDir, BRAIN_NUMBER_FILE), '5\n');
    const fake = await startFakeBrain({ brainNumber: 1 });
    const printed: string[] = [];
    startClient({ url: fake.url, stateDir, printed });
    await waitFor(() => printed.some((line) => /lower|brain number/i.test(line)), 'lower number');
    await sleep(800);
    const reasons = printed.filter((line) => /lower than the last accepted/i.test(line));
    expect(reasons).toHaveLength(1);
    expect(fake.received.filter((text) => text.includes('"hello"')).length).toBeGreaterThan(1);
  });

  it('retries a damaged brain number file and prints the reason once', async () => {
    const stateDir = tempDir();
    writeFileSync(path.join(stateDir, BRAIN_NUMBER_FILE), 'nope');
    const fake = await startFakeBrain();
    const printed: string[] = [];
    startClient({ url: fake.url, stateDir, printed });
    await waitFor(() => printed.some((line) => /damaged|unusable/i.test(line)), 'damaged file');
    await sleep(800);
    expect(printed.filter((line) => /damaged or unusable/i.test(line))).toHaveLength(1);
  });

  it('closes on a binary message and on a message over 1 MB', async () => {
    const fake = await startFakeBrain();
    const printed: string[] = [];
    startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.sendBinary(new Uint8Array([1, 2, 3]));
    await waitFor(() => printed.some((line) => /disconnect/i.test(line)), 'binary close');

    const fake2 = await startFakeBrain();
    const printed2: string[] = [];
    startClient({ url: fake2.url, printed: printed2 });
    await waitFor(() => fake2.received.some((text) => text.includes('"ping"')), 'ping 2');
    fake2.send('x'.repeat(1024 * 1024 + 1));
    await waitFor(() => printed2.some((line) => /disconnect/i.test(line)), 'oversize close');
  });

  it('does not send hello again until old work has ended after a disconnect', async () => {
    const fake = await startFakeBrain();
    const client = startClient({
      url: fake.url,
      switches: { abortEndMs: 200 },
    });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'wait-1',
        capability: 'sim.wait',
        args: { ms: 5_000 },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await sleep(30);
    const hellosBefore = fake.received.filter((text) => text.includes('"hello"')).length;
    fake.closeSocket();
    await sleep(50);
    expect(fake.received.filter((text) => text.includes('"hello"')).length).toBe(hellosBefore);
    await waitFor(() => fake.received.filter((text) => text.includes('"hello"')).length > hellosBefore, 'hello after work ended', 5_000);
    void client;
  });

  it('reconnects to the real brain after the brain restarts during a running action', async () => {
    const dir = tempDir('brain-restart-');
    const first = await startTestBrain(dir);
    const port = first.port;
    const connected: string[] = [];
    first.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    startClient({ url: `ws://127.0.0.1:${port}` });
    await waitFor(() => connected.includes(BODY_ID), 'first connect');
    const runId = first.startRun();
    void first.request(runId, BODY_ID, 'sim.wait', { ms: 5_000 }, Date.now() + 10_000);
    await sleep(50);
    await first.close();
    brains = brains.filter((brain) => brain !== first);
    const second = await startBrain({ dataDir: dir, port });
    brains.push(second);
    const connectedAgain: string[] = [];
    second.subscribe('bodyConnected', (event) => {
      connectedAgain.push(event.bodyId);
    });
    await waitFor(() => connectedAgain.includes(BODY_ID), 'reconnect after restart', 10_000);
  });

  it('ignores events from an old socket after reconnecting', async () => {
    const fake = await startFakeBrain();
    const printed: string[] = [];
    startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.closeSocket();
    await waitFor(() => printed.filter((line) => /disconnect/i.test(line)).length >= 1, 'disconnect');
    await waitFor(() => fake.received.filter((text) => text.includes('"hello"')).length >= 2, 'second hello');
    fake.sendOn(0, JSON.stringify({ t: 'stop', reason: 'late' }));
    await sleep(50);
    expect(printed.filter((line) => line === 'stop')).toHaveLength(0);
  });

  it('stops local work at once and sends only the newest user_stop after the next welcome', async () => {
    const fake = await startFakeBrain({ holdWelcome: true });
    const printed: string[] = [];
    const client = startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"hello"')), 'hello');
    expect(fake.received.map((text) => (JSON.parse(text) as { t: string }).t)).toEqual(['hello']);
    client.userStop('key');
    await waitFor(() => printed.includes('stop'), 'local stop');
    expect(fake.received.some((text) => text.includes('"user_stop"'))).toBe(false);
    client.userStop('button');
    fake.releaseWelcome();
    await waitFor(() => fake.received.some((text) => text.includes('"user_stop"')), 'kept stop');
    const types = fake.received.map((text) => JSON.parse(text) as { t: string; source?: string });
    expect(types[0]?.t).toBe('hello');
    const stop = types.find((item) => item.t === 'user_stop');
    expect(stop).toMatchObject({ t: 'user_stop', source: 'button' });
    expect(types.filter((item) => item.t === 'user_stop')).toHaveLength(1);
    const helloAt = types.findIndex((item) => item.t === 'hello');
    const stopAt = types.findIndex((item) => item.t === 'user_stop');
    expect(stopAt).toBeGreaterThan(helloAt);
  });

  it('keeps a user_stop pressed while disconnected and sends it after the next welcome', async () => {
    const fake = await startFakeBrain();
    const printed: string[] = [];
    const client = startClient({ url: fake.url, printed });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'first ping');
    fake.closeSocket();
    await waitFor(() => printed.some((line) => /disconnect/i.test(line)), 'disconnect');
    client.userStop('key');
    await waitFor(() => printed.filter((line) => line === 'stop').length >= 1, 'local stop while disconnected');
    await waitFor(() => fake.received.filter((text) => text.includes('"hello"')).length >= 2, 'second hello');
    await waitFor(() => fake.received.some((text) => text.includes('"user_stop"')), 'stop after welcome');
    const messages = fake.received.map((text) => JSON.parse(text) as { t: string; source?: string });
    const secondHello = messages.findIndex((item, index) => item.t === 'hello' && index > 0);
    expect(secondHello).toBeGreaterThan(0);
    expect(messages[secondHello]?.t).toBe('hello');
    const after = messages.slice(secondHello);
    expect(after[0]?.t).toBe('hello');
    expect(after.some((item) => item.t === 'user_stop' && item.source === 'key')).toBe(true);
    const stopAt = after.findIndex((item) => item.t === 'user_stop');
    const pingAt = after.findIndex((item) => item.t === 'ping');
    expect(stopAt).toBeGreaterThan(0);
    if (pingAt !== -1) expect(stopAt).toBeLessThan(pingAt);
  });

  it('drops a kept user_stop that is more than 10 seconds old', async () => {
    let mono = 0;
    const fake = await startFakeBrain({ holdWelcome: true });
    const printed: string[] = [];
    const client = startClient({ url: fake.url, printed, monoMs: () => mono });
    await waitFor(() => fake.received.some((text) => text.includes('"hello"')), 'hello');
    client.userStop('key');
    await waitFor(() => printed.includes('stop'), 'local stop');
    mono = 10_001;
    fake.releaseWelcome();
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping after welcome');
    expect(fake.received.some((text) => text.includes('"user_stop"'))).toBe(false);
  });

  it('sends a kept user_stop that is exactly 10 seconds old', async () => {
    let mono = 0;
    const fake = await startFakeBrain({ holdWelcome: true });
    const client = startClient({ url: fake.url, monoMs: () => mono });
    await waitFor(() => fake.received.some((text) => text.includes('"hello"')), 'hello');
    client.userStop('voice');
    expect(fake.received.some((text) => text.includes('"user_stop"'))).toBe(false);
    mono = 10_000;
    fake.releaseWelcome();
    await waitFor(() => fake.received.some((text) => text.includes('"user_stop"')), 'stop at 10s');
    const stop = fake.received
      .map((text) => JSON.parse(text) as { t: string; source?: string })
      .find((item) => item.t === 'user_stop');
    expect(stop).toMatchObject({ t: 'user_stop', source: 'voice' });
  });

  it('floods progress for the running action until the work ends', async () => {
    const fake = await startFakeBrain();
    startClient({ url: fake.url, switches: { floodProgress: true } });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'flood-wait',
        capability: 'sim.wait',
        args: { ms: 400 },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await waitFor(
      () => fake.received.filter((text) => text.includes('"flood-wait"') && text.includes('"progress"')).length >= 20,
      'progress flood',
    );
    await waitFor(() => fake.received.some((text) => text.includes('"flood-wait"') && text.includes('"result"')), 'wait result');
    const after = fake.received.filter((text) => text.includes('"flood-wait"') && text.includes('"progress"')).length;
    await sleep(50);
    expect(fake.received.filter((text) => text.includes('"flood-wait"') && text.includes('"progress"')).length).toBe(after);
  });

  it('does not keep results or progress from the old connection', async () => {
    const fake = await startFakeBrain();
    const client = startClient({ url: fake.url, switches: { abortEndMs: 200 } });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'old-wait',
        capability: 'sim.wait',
        args: { ms: 5_000 },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await waitFor(() => fake.received.some((text) => text.includes('"old-wait"') && text.includes('"progress"')), 'progress');
    fake.pause();
    fake.closeSocket();
    client.userStop('key');
    fake.resume();
    await waitFor(() => fake.received.filter((text) => text.includes('"hello"')).length >= 2, 'second hello');
    await waitFor(() => fake.received.some((text) => text.includes('"user_stop"')), 'kept stop');
    const messages = fake.received.map((text) => JSON.parse(text) as { t: string; actionId?: string });
    const secondHello = messages.findIndex((item, index) => item.t === 'hello' && index > 0);
    const after = messages.slice(secondHello);
    expect(after[0]?.t).toBe('hello');
    expect(after.some((item) => item.t === 'result' && item.actionId === 'old-wait')).toBe(false);
    expect(after.some((item) => item.t === 'progress' && item.actionId === 'old-wait')).toBe(false);
  });
});
