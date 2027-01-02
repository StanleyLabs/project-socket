// Shared end-to-end harness: real brain, real sim, real sockets.
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROTOCOL_VERSION, type BrainToBody } from 'protocol';
import { startBrain, type Brain } from '../../../apps/brain/src/brain.ts';
import { createBrainClock, type BrainClock } from '../../../apps/brain/src/clock.ts';
import { ActionLogError, type ActionLog, type NewLogEntry } from '../../../apps/brain/src/log/action-log.ts';
import type { BrainEventMap, BrainEventName } from '../../../apps/brain/src/events/events.ts';
import { BRAIN_NUMBER_FILE } from 'body-kit';
import { SIM_CAPABILITIES } from '../src/capabilities.ts';
import { startSimClient, type ClientSwitches, type SimClient } from '../src/client.ts';
import { RECORD_NAME } from '../src/executor.ts';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const brainMain = fileURLToPath(new URL('../../../apps/brain/src/main.ts', import.meta.url));
const brainSrc = pathToFileURL(fileURLToPath(new URL('../../../apps/brain/src/brain.ts', import.meta.url))).href;
const simMain = fileURLToPath(new URL('../src/main.ts', import.meta.url));

export const STOP_LIMIT_MS = 500;
export const HOUR_MS = 3_600_000;

export type LogRow = NewLogEntry & { seq: number };

export type TrackedSim = {
  bodyId: string;
  stateDir: string;
  printed: string[];
  client: SimClient;
  wait: (check: () => boolean, label: string, ms?: number) => Promise<void>;
};

export type TrackedChild = {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stdout: () => string;
  stderr: () => string;
};

type Waiter = {
  check: () => boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

const temps: string[] = [];
const brains: Brain[] = [];
const clients: SimClient[] = [];
const children: TrackedChild[] = [];
const sockets: WebSocket[] = [];
const fakeBrains: Array<{ close: () => Promise<void> }> = [];
const cleanups: Array<() => Promise<void> | void> = [];

export function tempDir(prefix = 'e2e-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function recordPath(stateDir: string): string {
  return path.join(stateDir, RECORD_NAME);
}

function watchAndPoll(dir: string, ping: () => void): () => void {
  const watcher = watch(dir, () => {
    ping();
  });
  const poll = setInterval(() => {
    ping();
  }, 20);
  return () => {
    clearInterval(poll);
    watcher.close();
  };
}

export async function waitForRecord(stateDir: string, actionId: string, ms = 10_000): Promise<void> {
  if (readRecord(stateDir)?.actionId === actionId) return;
  mkdirSync(stateDir, { recursive: true });
  const waiter = createWaiter();
  const stopWatch = watchAndPoll(stateDir, () => {
    waiter.ping();
  });
  try {
    await waiter.wait(() => readRecord(stateDir)?.actionId === actionId, `record ${actionId}`, ms);
  } finally {
    stopWatch();
  }
}

export function readRecord(stateDir: string): { actionId: string; capability: string } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(recordPath(stateDir), 'utf8')) as {
      actionId?: unknown;
      capability?: unknown;
    };
    if (typeof parsed.actionId !== 'string' || typeof parsed.capability !== 'string') return undefined;
    return { actionId: parsed.actionId, capability: parsed.capability };
  } catch {
    return undefined;
  }
}

export function writeBrainNumber(stateDir: string, value: string): void {
  writeFileSync(path.join(stateDir, BRAIN_NUMBER_FILE), value);
}

function notify(waiters: Waiter[]): void {
  for (const waiter of [...waiters]) {
    if (!waiter.check()) continue;
    clearTimeout(waiter.timer);
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.resolve();
  }
}

export function createWaiter() {
  const waiters: Waiter[] = [];
  return {
    ping() {
      notify(waiters);
    },
    wait(check: () => boolean, label: string, ms = 10_000): Promise<void> {
      if (check()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          check,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            reject(new Error(`Timed out waiting for ${label}`));
          }, ms),
        };
        waiters.push(waiter);
      });
    },
  };
}

export function memoryLog() {
  const entries: LogRow[] = [];
  let seq = 0;
  const append = (entry: NewLogEntry) => {
    seq += 1;
    entries.push({ ...entry, seq });
    return { seq };
  };
  return {
    entries,
    wrapLog() {
      return {
        append,
        appendMany(list: NewLogEntry[]) {
          return list.map((entry) => append(entry));
        },
      };
    },
  };
}

export function recordingLog() {
  const entries: LogRow[] = [];
  const waiter = createWaiter();
  return {
    entries,
    wait: waiter.wait.bind(waiter),
    wrapLog(log: ActionLog) {
      return {
        append(entry: NewLogEntry) {
          const saved = log.append(entry);
          entries.push({ ...entry, seq: saved.seq });
          waiter.ping();
          return saved;
        },
        appendMany(list: NewLogEntry[]) {
          const saved = log.appendMany(list);
          list.forEach((entry, index) => {
            const row = saved[index];
            if (row) entries.push({ ...entry, seq: row.seq });
          });
          waiter.ping();
          return saved;
        },
      };
    },
  };
}

export function failingLog() {
  let fail = false;
  const entries: LogRow[] = [];
  return {
    entries,
    fail() {
      fail = true;
    },
    allow() {
      fail = false;
    },
    wrapLog(log: ActionLog) {
      return {
        append(entry: NewLogEntry) {
          if (fail) throw new ActionLogError('write_failed', `forced write_failed for ${entry.kind}`);
          const saved = log.append(entry);
          entries.push({ ...entry, seq: saved.seq });
          return saved;
        },
        appendMany(list: NewLogEntry[]) {
          if (fail) throw new ActionLogError('write_failed', `forced write_failed for ${list[0]?.kind ?? 'batch'}`);
          const saved = log.appendMany(list);
          list.forEach((entry, index) => {
            const row = saved[index];
            if (row) entries.push({ ...entry, seq: row.seq });
          });
          return saved;
        },
      };
    },
  };
}

export function brainClockOffset(offsetMs: number): BrainClock {
  return createBrainClock({ wallMs: () => Date.now() + offsetMs });
}

export async function startTestBrain(options?: {
  dir?: string;
  port?: number;
  clock?: BrainClock;
  wrapLog?: (log: ActionLog) => { append(entry: NewLogEntry): { seq: number }; appendMany(entries: NewLogEntry[]): { seq: number }[] };
}): Promise<Brain> {
  const brain = await startBrain({
    dataDir: options?.dir ?? tempDir('brain-'),
    port: options?.port ?? 0,
    ...(options?.clock !== undefined ? { clock: options.clock } : {}),
    ...(options?.wrapLog !== undefined ? { wrapLog: options.wrapLog } : {}),
  });
  brains.push(brain);
  return brain;
}

export function watchBrain(brain: Brain) {
  const events: Array<{ name: BrainEventName; event: BrainEventMap[BrainEventName] }> = [];
  const waiter = createWaiter();
  const names: BrainEventName[] = [
    'bodyConnected',
    'bodyDisconnected',
    'actionSent',
    'actionFinished',
    'stopRequested',
    'progressReported',
  ];
  const unsubs = names.map((name) =>
    brain.subscribe(name, (event) => {
      events.push({ name, event });
      waiter.ping();
    }),
  );
  cleanups.push(() => {
    for (const unsub of unsubs) unsub();
  });
  return {
    events,
    wait: waiter.wait.bind(waiter),
    connected(bodyId: string) {
      return events.some((item) => item.name === 'bodyConnected' && (item.event as { bodyId: string }).bodyId === bodyId);
    },
    finished(actionId: string) {
      return events.find(
        (item) => item.name === 'actionFinished' && (item.event as { actionId: string }).actionId === actionId,
      )?.event as BrainEventMap['actionFinished'] | undefined;
    },
  };
}

export function startTestSim(options: {
  url: string;
  bodyId: string;
  stateDir?: string;
  switches?: ClientSwitches;
  monoMs?: () => number;
}): TrackedSim {
  const printed: string[] = [];
  const waiter = createWaiter();
  const stateDir = options.stateDir ?? tempDir('sim-');
  mkdirSync(stateDir, { recursive: true });
  const stopWatch = watchAndPoll(stateDir, () => {
    waiter.ping();
  });
  cleanups.push(() => {
    stopWatch();
  });
  const client = startSimClient({
    url: options.url,
    bodyId: options.bodyId,
    stateDir,
    print(line) {
      printed.push(line);
      waiter.ping();
    },
    ...(options.switches !== undefined ? { switches: options.switches } : {}),
    ...(options.monoMs !== undefined ? { monoMs: options.monoMs } : {}),
  });
  clients.push(client);
  return { bodyId: options.bodyId, stateDir, printed, client, wait: waiter.wait.bind(waiter) };
}

export function spawnTracked(command: string, args: string[], env?: NodeJS.ProcessEnv): TrackedChild & {
  wait: (check: () => boolean, label: string, ms?: number) => Promise<void>;
} {
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let stdout = '';
  let stderr = '';
  const waiter = createWaiter();
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    waiter.ping();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    waiter.ping();
  });
  const tracked: TrackedChild & { wait: typeof waiter.wait } = {
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
    wait: waiter.wait.bind(waiter),
  };
  children.push(tracked);
  return tracked;
}

export function spawnBrain(dir: string, port = 0) {
  return spawnTracked(process.execPath, [brainMain], {
    ...process.env,
    DATA_DIR: dir,
    PORT: String(port),
  });
}

export function spawnSim(options: { url: string; bodyId: string; stateDir: string }) {
  return spawnTracked(process.execPath, [simMain], {
    ...process.env,
    BRAIN_URL: options.url,
    BODY_ID: options.bodyId,
    SIM_STATE_DIR: options.stateDir,
  });
}

export function killChild(child: ChildProcess): void {
  if (process.platform === 'win32') child.kill();
  else child.kill('SIGKILL');
}

export async function closeHarness(): Promise<void> {
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch {
      // Cleanup must not hide the test error.
    }
  }
  cleanups.length = 0;
  for (const client of clients) {
    try {
      await client.close();
    } catch {
      // Already closed.
    }
  }
  clients.length = 0;
  for (const brain of brains) {
    try {
      await brain.close();
    } catch {
      // Already closed.
    }
  }
  brains.length = 0;
  for (const socket of sockets) {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
  sockets.length = 0;
  for (const fake of fakeBrains) {
    try {
      await fake.close();
    } catch {
      // Already closed.
    }
  }
  fakeBrains.length = 0;
  for (const tracked of children) {
    try {
      killChild(tracked.child);
    } catch {
      // Already gone.
    }
    try {
      await tracked.exited;
    } catch {
      // Already gone.
    }
  }
  children.length = 0;
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps.length = 0;
}

export function ranAction(sim: TrackedSim, actionId: string): boolean {
  return sim.printed.includes(`action ${actionId}`);
}

export function logHas(entries: LogRow[], kind: string, actionId?: string): boolean {
  return entries.some((entry) => entry.kind === kind && (actionId === undefined || entry.actionId === actionId));
}

export async function readLogRows(dir: string): Promise<Array<{ actionId: string | null; kind: string; detail: string | null }>> {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1], { readOnly: true, timeout: 0 });
    const rows = db.prepare('SELECT action_id AS actionId, kind, detail FROM entries ORDER BY seq').all();
    db.close();
    process.stdout.write(JSON.stringify(rows));
  `;
  const child = spawnTracked(process.execPath, ['--input-type=module', '-e', script, path.join(dir, 'actions.db')]);
  const result = await child.exited;
  if (result.code !== 0) throw new Error(`log reader failed: ${child.stderr()}`);
  return JSON.parse(child.stdout()) as Array<{ actionId: string | null; kind: string; detail: string | null }>;
}

export function spawnBrainDriver(dir: string, port: number) {
  return spawnTracked(process.execPath, [
    '--input-type=module',
    '-e',
    `import { startBrain } from ${JSON.stringify(brainSrc)};
     const brain = await startBrain({ dataDir: ${JSON.stringify(dir)}, port: ${port} });
     process.stdout.write(JSON.stringify({ port: brain.port }) + '\\n');
     brain.subscribe('bodyConnected', () => {
       const runId = brain.startRun();
       const pending = brain.request(runId, 'sim-1', 'sim.wait', { ms: 20000 }, Date.now() + 30000);
       process.stdout.write(JSON.stringify({ actionId: pending.actionId }) + '\\n');
     });
     setInterval(() => {}, 1000);`,
  ]);
}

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

/** A brain that welcomes the sim and never answers ping, so no clock is measured. */
export async function startFakeBrainWithoutClock(): Promise<{
  url: string;
  received: string[];
  send: (message: unknown) => void;
  wait: (check: () => boolean, label: string, ms?: number) => Promise<void>;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  let live: Socket | undefined;
  let pending = Buffer.alloc(0);
  const received: string[] = [];
  const waiter = createWaiter();
  const fake = {
    url: '',
    received,
    send(message: unknown) {
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      live?.write(encodeFrame(Buffer.from(text, 'utf8'), 1));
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
        if (frame.opcode === 8) {
          socket.end();
          continue;
        }
        if (frame.opcode === 9) {
          socket.write(encodeFrame(frame.payload, 10));
          continue;
        }
        if (frame.opcode !== 1) continue;
        const text = frame.payload.toString('utf8');
        received.push(text);
        waiter.ping();
        try {
          const message = JSON.parse(text) as { t?: string };
          if (message.t === 'hello') {
            fake.send({ t: 'welcome', brainNumber: 1 });
          }
        } catch {
          // Ignore frames the test does not need to decode.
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
  fakeBrains.push(fake);
  return Object.assign(fake, { wait: waiter.wait.bind(waiter) });
}

export async function openRawBody(port: number, bodyId: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  sockets.push(socket);
  const received: BrainToBody[] = [];
  const waiter = createWaiter();
  socket.addEventListener('open', () => {
    waiter.ping();
  });
  socket.addEventListener('message', (event) => {
    try {
      received.push(JSON.parse(String(event.data)) as BrainToBody);
    } catch {
      // Ignore frames the test does not need to decode.
    }
    waiter.ping();
  });
  socket.addEventListener('close', () => {
    waiter.ping();
  });
  await waiter.wait(() => socket.readyState === WebSocket.OPEN, `raw open ${bodyId}`);
  socket.send(
    JSON.stringify({
      t: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      bodyId,
      kind: 'sim',
      capabilities: SIM_CAPABILITIES,
    }),
  );
  await waiter.wait(() => received.some((message) => message.t === 'welcome'), `raw welcome ${bodyId}`);
  socket.send(JSON.stringify({ t: 'ping', id: 1 }));
  await waiter.wait(() => received.some((message) => message.t === 'pong'), `raw pong ${bodyId}`);
  return {
    socket,
    received,
    wait: waiter.wait.bind(waiter),
    send(message: unknown) {
      socket.send(typeof message === 'string' ? message : JSON.stringify(message));
    },
  };
}
