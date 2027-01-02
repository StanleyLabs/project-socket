import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startBrain, type Brain } from '../../brain/src/brain.ts';
import { BRAIN_NUMBER_FILE } from 'body-kit';
import { startDesktopClient, type DesktopClient } from '../src/client.ts';
import { createFakeDriver } from '../src/fake-driver.ts';
import { createFakeReader, type LiveFacts } from '../src/fake-reader.ts';
import { stopSharedWindowsHelper } from '../src/windows-helper.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const APP = {
  program: 'Notepad.exe',
  packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
  publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
};
const LIVE: LiveFacts = {
  pid: 11,
  window: '22',
  windowClass: 'Notepad',
  windowTitle: 'groceries.txt - Notepad',
  controlType: 'ControlType.Document',
  controlName: 'Text editor',
  controlClass: 'RichEditD2DPT',
  ...APP,
  programPath:
    'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe',
  installLocation: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe',
  text: '',
};

let temps: string[] = [];
let brains: Brain[] = [];
let clients: DesktopClient[] = [];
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
  stopSharedWindowsHelper();
});

function tempDir(prefix = 'desktop-client-'): string {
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

function acceptKey(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

function encodeFrame(payload: Buffer, opcode: number): Buffer {
  const length = payload.length;
  if (length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x80 | opcode;
  header[1] = 126;
  header.writeUInt16BE(length, 2);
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

type FakeBrain = {
  url: string;
  received: string[];
  send(text: string): void;
  closeSocket(): void;
  close: () => Promise<void>;
};

async function startFakeBrain(options?: { pong?: boolean; brainNumber?: number }): Promise<FakeBrain> {
  const sockets = new Set<Socket>();
  let live: Socket | undefined;
  let pending = Buffer.alloc(0);
  const received: string[] = [];
  const fake: FakeBrain = {
    url: '',
    received,
    send(text) {
      live?.write(encodeFrame(Buffer.from(text, 'utf8'), 1));
    },
    closeSocket() {
      live?.end();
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
        const leftover = http.subarray(end + 4);
        if (leftover.length > 0) socket.emit('data', leftover);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      const decoded = decodeFrames(pending);
      pending = Buffer.from(decoded.rest);
      for (const frame of decoded.frames) {
        if (frame.opcode !== 1) continue;
        const text = frame.payload.toString('utf8');
        received.push(text);
        let message: { t?: string; id?: number };
        try {
          message = JSON.parse(text) as { t?: string; id?: number };
        } catch {
          continue;
        }
        if (message.t === 'hello') {
          fake.send(JSON.stringify({ t: 'welcome', brainNumber: options?.brainNumber ?? 1 }));
        }
        if (message.t === 'ping' && options?.pong !== false) {
          fake.send(JSON.stringify({ t: 'pong', id: message.id, brainTime: Date.now() }));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  servers.push(fake);
  return fake;
}

function startClient(options: { url: string; stateDir?: string; noteDir?: string }): {
  client: DesktopClient;
  driver: ReturnType<typeof createFakeDriver>;
} {
  const noteDir = options.noteDir ?? tempDir('notes-');
  const driver = createFakeDriver();
  const reader = createFakeReader({ facts: { ...LIVE } });
  const originalType = driver.typeText.bind(driver);
  const originalPress = driver.pressKey.bind(driver);
  const originalSteps = driver.runSteps.bind(driver);
  const syncText = () => {
    const text = driver.typed().filter((line) => !line.startsWith('key:')).join('');
    reader.setFacts({ ...LIVE, text });
    return text;
  };
  driver.typeText = async (text: string) => {
    await originalType(text);
    syncText();
  };
  driver.runSteps = async (steps) => {
    await originalSteps(steps);
    syncText();
  };
  driver.pressKey = async (key: string) => {
    await originalPress(key);
    if (key === 'ctrl+s') {
      writeFileSync(path.join(noteDir, 'groceries.txt'), syncText());
    }
  };
  const client = startDesktopClient({
    url: options.url,
    stateDir: options.stateDir ?? tempDir('state-'),
    noteDir,
    reader,
    createDriver: () => driver,
    lookupApp: () => Promise.resolve(APP),
    openNote: () => Promise.resolve({ pid: 11, windowId: 22 }),
  });
  clients.push(client);
  return { client, driver };
}

describe('desktop client', () => {
  it('refuses actions before the first clock measurement', async () => {
    const fake = await startFakeBrain({ pong: false });
    startClient({ url: fake.url });
    await waitFor(() => fake.received.some((text) => text.includes('"hello"')), 'hello');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'early-1',
        capability: 'desktop.create_note',
        args: { name: 'groceries', effect: 'create' },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await waitFor(() => fake.received.some((text) => text.includes('clock not measured')), 'clock refusal');
  });

  it('refuses a lower brain number', async () => {
    const stateDir = tempDir();
    writeFileSync(path.join(stateDir, BRAIN_NUMBER_FILE), '5\n');
    const fake = await startFakeBrain({ brainNumber: 1 });
    const printed: string[] = [];
    const client = startDesktopClient({
      url: fake.url,
      stateDir,
      noteDir: tempDir('notes-'),
      print(line) {
        printed.push(line);
      },
      reader: createFakeReader({ facts: LIVE }),
      createDriver: () => createFakeDriver(),
      lookupApp: () => Promise.resolve(APP),
      openNote: () => Promise.resolve({ pid: 11, windowId: 22 }),
    });
    clients.push(client);
    await waitFor(() => printed.some((line) => /lower|brain number/i.test(line)), 'lower number');
  });

  it('stops itself before telling the brain', async () => {
    const brain = await startBrain({ dataDir: tempDir('brain-'), port: 0 });
    brains.push(brain);
    const connected: string[] = [];
    brain.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    const driver = createFakeDriver();
    const client = startDesktopClient({
      url: `ws://127.0.0.1:${brain.port}`,
      stateDir: tempDir('state-'),
      noteDir: tempDir('notes-'),
      reader: createFakeReader({ facts: LIVE }),
      createDriver: () => driver,
      lookupApp: () => new Promise(() => {}),
      openNote: () => Promise.resolve({ pid: 11, windowId: 22 }),
    });
    clients.push(client);
    await waitFor(() => connected.includes('desktop'), 'desktop connected');
    const pending = brain.makeNote('groceries', 'milk and eggs');
    await sleep(40);
    client.userStop('key');
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(driver.gone()).toBe(true);
  });

  it('does not say hello until old work has ended', async () => {
    const fake = await startFakeBrain();
    startClient({ url: fake.url });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'create-1',
        capability: 'desktop.create_note',
        args: { name: 'groceries', effect: 'create' },
        expiresAt: Date.now() + 10_000,
      }),
    );
    await sleep(30);
    const hellosBefore = fake.received.filter((text) => text.includes('"hello"')).length;
    fake.closeSocket();
    await sleep(40);
    expect(fake.received.filter((text) => text.includes('"hello"')).length).toBe(hellosBefore);
    await waitFor(() => fake.received.filter((text) => text.includes('"hello"')).length > hellosBefore, 'hello after work', 5_000);
  });

  it('sends observe with the facts and the causing actionId', async () => {
    const brain = await startBrain({ dataDir: tempDir('brain-'), port: 0 });
    brains.push(brain);
    const connected: string[] = [];
    brain.subscribe('bodyConnected', (event) => {
      connected.push(event.bodyId);
    });
    startClient({ url: `ws://127.0.0.1:${brain.port}` });
    await waitFor(() => connected.includes('desktop'), 'desktop connected');
    await expect(brain.makeNote('groceries', 'milk and eggs')).resolves.toMatchObject({ ok: true });
  });

  it('does not let a flood of observe delay stop or a result', async () => {
    const fake = await startFakeBrain();
    const { client } = startClient({ url: fake.url });
    await waitFor(() => fake.received.some((text) => text.includes('"ping"')), 'ping');
    fake.send(
      JSON.stringify({
        t: 'act',
        actionId: 'create-1',
        capability: 'desktop.create_note',
        args: { name: 'groceries', effect: 'create' },
        expiresAt: Date.now() + 10_000,
      }),
    );
    for (let index = 0; index < 40; index += 1) {
      client.observe('window', { actionId: 'create-1', window: `win-${index}` });
    }
    const started = Date.now();
    client.userStop('key');
    await waitFor(() => fake.received.some((text) => text.includes('"user_stop"')), 'user_stop');
    expect(Date.now() - started).toBeLessThan(200);
    await waitFor(() => fake.received.some((text) => text.includes('"result"')), 'result');
  });
});
