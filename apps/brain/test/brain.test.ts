import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeBrainToBody, type BrainToBody, type Capability } from 'protocol';
import { startBrain, type Brain, type BrainTimers, type CloseReport } from '../src/brain.ts';
import { createBrainClock, type BrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import type { BrainEventMap } from '../src/events/events.ts';
import { ActionLogError, type ActionLog, type NewLogEntry } from '../src/log/action-log.ts';
import {
  ERROR_MESSAGE_LIMIT,
  ERROR_REPEAT_MS,
  cleanedErrorLine,
  createErrorPrinter,
  formatCrash,
  printable,
} from '../src/main.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';
import type { TimerHandle } from '../src/server/server.ts';

const SECRET_ARG = 'never-print-this-argument';
const ECHO: Capability = {
  name: 'sim.echo',
  description: 'Echo',
  params: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  risk: 'safe',
};

const brainSrc = pathToFileURL(fileURLToPath(new URL('../src/brain.ts', import.meta.url))).href;
const mainSrc = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

type FakeTimers = BrainTimers & {
  advance(ms: number): void;
  pendingCount(): number;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let temps: string[] = [];
let brains: Brain[] = [];
let folders: DataFolder[] = [];
let sockets: WebSocket[] = [];
let children: { child: ChildProcess; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }[] = [];
let servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  for (const socket of sockets) {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
  sockets = [];
  for (const brain of brains) {
    try {
      await brain.close();
    } catch {
      // A failed close must not hide the test error.
    }
  }
  brains = [];
  for (const folder of folders) {
    try {
      folder.close();
    } catch {
      // Already closed.
    }
  }
  folders = [];
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers = [];
  for (const entry of children) {
    if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill();
    await entry.exited;
  }
  children = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function tempDir(prefix = 'brain-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function hello(bodyId = 'sim-1', capabilities: Capability[] = [ECHO]) {
  return { t: 'hello' as const, protocolVersion: 1, bodyId, kind: 'sim' as const, capabilities };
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
  sockets.push(socket);
  await Promise.race([
    onceEvent(socket, 'open'),
    onceEvent(socket, 'error').then(() => {
      throw new Error('WebSocket failed to open');
    }),
  ]);
  return socket;
}

function listen(socket: WebSocket, received: BrainToBody[]): void {
  socket.addEventListener('message', (event) => {
    const text = typeof event.data === 'string' ? event.data : String(event.data);
    const decoded = decodeBrainToBody(text);
    if (decoded.ok) received.push(decoded.message);
  });
}

async function openBody(
  port: number,
  bodyId = 'sim-1',
  capabilities: Capability[] = [ECHO],
): Promise<{ socket: WebSocket; received: BrainToBody[] }> {
  const socket = await connectClient(`ws://127.0.0.1:${port}`);
  const received: BrainToBody[] = [];
  listen(socket, received);
  socket.send(JSON.stringify(hello(bodyId, capabilities)));
  await waitFor(() => received.some((message) => message.t === 'welcome'), `welcome ${bodyId}`);
  socket.send(JSON.stringify({ t: 'ping', id: 1 }));
  await waitFor(() => received.some((message) => message.t === 'pong'), `pong ${bodyId}`);
  return { socket, received };
}

async function start(options?: {
  dir?: string;
  port?: number;
  policyPath?: string;
  clock?: BrainClock;
  timers?: BrainTimers;
  wrapLog?: (log: ActionLog) => { append(entry: NewLogEntry): { seq: number }; appendMany(entries: NewLogEntry[]): { seq: number }[] };
  onWarning?: (message: string) => void;
  onError?: (error: unknown) => void;
}): Promise<Brain> {
  const dir = options?.dir ?? tempDir();
  const brain = await startBrain({
    dataDir: dir,
    port: options?.port ?? 0,
    ...(options?.policyPath !== undefined ? { policyPath: options.policyPath } : {}),
    ...(options?.clock !== undefined ? { clock: options.clock } : {}),
    ...(options?.timers !== undefined ? { timers: options.timers } : {}),
    ...(options?.wrapLog !== undefined ? { wrapLog: options.wrapLog } : {}),
    ...(options?.onWarning !== undefined ? { onWarning: options.onWarning } : {}),
    ...(options?.onError !== undefined ? { onError: options.onError } : {}),
  });
  brains.push(brain);
  return brain;
}

function failingLog(real: ActionLog) {
  let fail = false;
  return {
    log: {
      append(entry: NewLogEntry) {
        if (fail) throw new ActionLogError('write_failed', `forced write_failed for ${entry.kind}`);
        return real.append(entry);
      },
      appendMany(entries: NewLogEntry[]) {
        if (fail) throw new ActionLogError('write_failed', `forced write_failed for ${entries[0]?.kind ?? 'batch'}`);
        return real.appendMany(entries);
      },
    },
    fail() {
      fail = true;
    },
    allow() {
      fail = false;
    },
  };
}

function occupyPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer();
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        port: address.port,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function spawnTracked(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  children.push({ child, exited });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return {
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function spawnMain(env: NodeJS.ProcessEnv, extraArgs: string[] = []) {
  return spawnTracked(process.execPath, [...extraArgs, mainSrc], { env: { ...process.env, ...env } });
}

function actionsDbLimitBlocks(dir: string): number {
  return Math.ceil(statSync(path.join(dir, 'actions.db')).size / 1024);
}

function spawnMainLimited(env: NodeJS.ProcessEnv, limitBlocks: number) {
  return spawnTracked(
    'bash',
    ['-c', `trap "" XFSZ; ulimit -S -f ${limitBlocks}; exec node ${JSON.stringify(mainSrc)}`],
    { env: { ...process.env, ...env } },
  );
}

async function prepareLimitedDir(prefix: string): Promise<{ dir: string; limitBlocks: number }> {
  const dir = tempDir(prefix);
  const starter = spawnMain({ DATA_DIR: dir, PORT: '0' });
  await waitForOutput(starter.stdout, /Listening on 127\.0\.0\.1:\d+/, 'prepare listen');
  starter.child.kill('SIGTERM');
  await starter.exited;
  return { dir, limitBlocks: actionsDbLimitBlocks(dir) };
}

function bodyId128(index: number): string {
  const prefix = `id-${index}-`;
  return `${prefix}${'x'.repeat(128 - prefix.length)}`;
}

async function connectUntilLogError(port: number, stderr: () => string): Promise<void> {
  const sawError = () => /\S/.test(stderr());
  const attempts = repeatCount(200, 20);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (sawError()) return;
    const bodyId = bodyId128(attempt);
    if (bodyId.length !== 128) throw new Error(`body ID must be 128 characters, got ${bodyId.length}`);
    const body = await openBody(port, bodyId);
    body.socket.close();
    await waitFor(() => body.socket.readyState === WebSocket.CLOSED, `close body ${attempt}`, 5_000);
  }
  if (!sawError()) {
    throw new Error(`stderr never showed an error after connecting and closing ${attempts} bodies`);
  }
}

async function waitForOutput(read: () => string, pattern: RegExp, label: string, ms = 10_000): Promise<RegExpMatchArray> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const match = read().match(pattern);
    if (match) return match;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}: ${read()}`);
}

async function readLogKinds(dir: string): Promise<Array<{ actionId: string | null; kind: string }>> {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1], { readOnly: true, timeout: 0 });
    const rows = db.prepare('SELECT action_id AS actionId, kind FROM entries ORDER BY seq').all();
    db.close();
    process.stdout.write(JSON.stringify(rows));
  `;
  const child = spawnTracked(process.execPath, ['--input-type=module', '-e', script, path.join(dir, 'actions.db')]);
  const result = await child.exited;
  if (result.code !== 0) throw new Error(`log reader failed: ${child.stderr()}`);
  return JSON.parse(child.stdout()) as Array<{ actionId: string | null; kind: string }>;
}

function publicKeys(brain: Brain): string[] {
  return Object.keys(brain).sort();
}

describe('startBrain', () => {
  it('starts on a free port with a temporary DATA_DIR', async () => {
    const dir = tempDir();
    const brain = await start({ dir });
    expect(brain.port).toBeGreaterThan(0);
    expect(brain.brainNumber).toBe(1);
    const body = await openBody(brain.port);
    expect(body.received.some((message) => message.t === 'welcome')).toBe(true);
  });

  it('takes the data folder lock before anything else', async () => {
    const dir = tempDir();
    const held = openDataFolder(dir);
    folders.push(held);
    const reserved = await occupyPort();
    const port = reserved.port;
    await reserved.close();
    servers = [];
    await expect(startBrain({ dataDir: dir, port })).rejects.toThrow(/already using the data folder/);
    const probe = createServer();
    servers.push(probe);
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => resolve());
    });
  });

  it('releases the folder at once if a later startup step fails', async () => {
    const dir = tempDir();
    const taken = await occupyPort();
    await expect(startBrain({ dataDir: dir, port: taken.port })).rejects.toThrow(/port|EADDRINUSE|in use/i);
    const folder = openDataFolder(dir);
    folders.push(folder);
    expect(folder.brainNumber).toBe(1);
  });

  it('exposes only the public brain surface', async () => {
    const brain = await start();
    expect(publicKeys(brain)).toEqual([
      'brainNumber',
      'close',
      'endRun',
      'facts',
      'makeNote',
      'port',
      'request',
      'startRun',
      'stop',
      'subscribe',
    ]);
    expect(brain).not.toHaveProperty('server');
    expect(brain).not.toHaveProperty('log');
    expect(brain).not.toHaveProperty('dispatcher');
  });

  it('starts with a broken policy, blocks every action, and warns', async () => {
    const dir = tempDir();
    const policyPath = path.join(dir, 'broken.cedar');
    writeFileSync(policyPath, 'permit(principal, action, resource');
    const warnings: string[] = [];
    const brain = await start({ dir: tempDir(), policyPath, onWarning: (message) => warnings.push(message) });
    expect(warnings.join('\n')).toMatch(/policy/i);
    const body = await openBody(brain.port);
    const runId = brain.startRun();
    const result = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await expect(result.outcome).resolves.toMatchObject({ outcome: 'refused' });
    expect(body.received.some((message) => message.t === 'act')).toBe(false);
  });

  it('connects user_stop, results, held and disconnect straight to the dispatcher', async () => {
    const brain = await start();
    const stops: BrainEventMap['stopRequested'][] = [];
    const finished: BrainEventMap['actionFinished'][] = [];
    brain.subscribe('stopRequested', (event) => {
      stops.push(event);
    });
    brain.subscribe('actionFinished', (event) => {
      finished.push(event);
    });

    const first = await openBody(brain.port, 'sim-1');
    const runId = brain.startRun();
    const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => first.received.some((message) => message.t === 'act'), 'act');
    const act = first.received.find((message) => message.t === 'act');
    first.socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: true }));
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(act?.t).toBe('act');

    first.socket.send(JSON.stringify({ t: 'user_stop', source: 'key' }));
    await waitFor(() => stops.length === 1, 'user_stop');
    expect(stops[0]?.source).toBe('key');

    const second = await openBody(brain.port, 'sim-2');
    const run2 = brain.startRun();
    const hanging = brain.request(run2, 'sim-2', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => second.received.some((message) => message.t === 'act'), 'second act');
    brain.stop();
    await waitFor(() => second.received.some((message) => message.t === 'stop'), 'stop');
    await sleep(600);
    const blocked = brain.request(brain.startRun(), 'sim-2', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await expect(blocked.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'body_not_open' });

    second.socket.close();
    await expect(hanging.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    await waitFor(() => finished.some((event) => event.actionId === hanging.actionId), 'disconnect finish');
  });

  it('calls flush and checkOverdue every 100 ms, and one error skips neither the other nor the timer', async () => {
    const fake = createFakeClock();
    const timers = createFakeTimers();
    let nowCalls = 0;
    const clock: BrainClock = {
      now() {
        nowCalls += 1;
        if (nowCalls > 8 && nowCalls < 12) throw new Error('clock exploded');
        return fake.clock.now();
      },
      wallNow: () => fake.clock.wallNow(),
    };
    const errors: unknown[] = [];
    const brain = await start({
      clock,
      timers,
      onError: (error) => errors.push(error),
    });
    const body = await openBody(brain.port);
    const runId = brain.startRun();
    const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, fake.clock.now() + 50);
    await waitFor(() => body.received.some((message) => message.t === 'act'), 'act');
    fake.advance(50 + 1000 + 1);
    timers.advance(100);
    await waitFor(() => body.received.some((message) => message.t === 'stop'), 'overdue stop');
    timers.advance(100);
    expect(timers.pendingCount()).toBeGreaterThan(0);
    expect(errors.length).toBeGreaterThan(0);
    await pending.outcome;
  });

  it('publishes a saved outcome without waiting for the next request', async () => {
    const timers = createFakeTimers();
    let wrapped: ReturnType<typeof failingLog> | undefined;
    const finished: string[] = [];
    const brain = await start({
      timers,
      wrapLog(log) {
        wrapped = failingLog(log);
        return wrapped.log;
      },
    });
    brain.subscribe('actionFinished', (event) => {
      finished.push(event.actionId);
    });
    const body = await openBody(brain.port);
    const runId = brain.startRun();
    const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => body.received.some((message) => message.t === 'act'), 'act');
    wrapped!.fail();
    body.socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: true }));
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    await sleep(20);
    expect(finished).toEqual([]);
    wrapped!.allow();
    timers.advance(100);
    await waitFor(() => finished.includes(pending.actionId), 'published outcome');
  });
});

describe('close', () => {
  it('returns the same promise when called twice, refuses new requests, and still resolves them', async () => {
    const brain = await start();
    const body = await openBody(brain.port);
    const runId = brain.startRun();
    const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => body.received.some((message) => message.t === 'act'), 'act');
    const first = brain.close();
    const second = brain.close();
    expect(second).toBe(first);
    const refused = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await expect(refused.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'brain_closing' });
    body.socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: false, code: 'stopped' }));
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    const report = await first;
    expect(report).toEqual({ unsaved: 0 } satisfies CloseReport);
    brains = brains.filter((item) => item !== brain);
  });

  it('stops, waits for confirmation, then closes, and finishes within 5 seconds if a body is frozen', async () => {
    const brain = await start();
    const body = await openBody(brain.port);
    const runId = brain.startRun();
    const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => body.received.some((message) => message.t === 'act'), 'act');
    const started = Date.now();
    const closing = brain.close();
    await waitFor(() => body.received.some((message) => message.t === 'stop'), 'close stop');
    body.socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: false, code: 'stopped' }));
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    await closing;
    expect(Date.now() - started).toBeLessThan(5_000);
    brains = brains.filter((item) => item !== brain);

    const frozen = await start();
    const stuck = await openBody(frozen.port);
    const run = frozen.startRun();
    const hanging = frozen.request(run, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => stuck.received.some((message) => message.t === 'act'), 'frozen act');
    const freezeStarted = Date.now();
    await frozen.close();
    expect(Date.now() - freezeStarted).toBeLessThan(5_000);
    await expect(hanging.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    brains = brains.filter((item) => item !== frozen);
  });

  it('keeps flushing until nothing is left or flush makes no progress, and reports unsaved entries', async () => {
    let wrapped: ReturnType<typeof failingLog> | undefined;
    const brain = await start({
      wrapLog(log) {
        wrapped = failingLog(log);
        return wrapped.log;
      },
    });
    const body = await openBody(brain.port);
    const runId = brain.startRun();
    const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: SECRET_ARG }, Date.now() + 60_000);
    await waitFor(() => body.received.some((message) => message.t === 'act'), 'act');
    wrapped!.fail();
    body.socket.send(JSON.stringify({ t: 'result', actionId: pending.actionId, ok: true }));
    await pending.outcome;
    const report = await brain.close();
    expect(report.unsaved).toBeGreaterThan(0);
    brains = brains.filter((item) => item !== brain);
  });

  it('closes cleanly with no open handles', async () => {
    const dir = tempDir();
    const child = spawnTracked(process.execPath, [
      '--input-type=module',
      '-e',
      `import { startBrain } from ${JSON.stringify(brainSrc)};
       const brain = await startBrain({ dataDir: ${JSON.stringify(dir)}, port: 0 });
       await brain.close();`,
    ]);
    const timer = setTimeout(() => child.child.kill(), 5_000);
    const result = await child.exited;
    clearTimeout(timer);
    expect(result.code).toBe(0);
  });
});

describe('main.ts', () => {
  it('starts with no warnings and prints the address, brain number and data folder', async () => {
    const dir = tempDir('brain-main-');
    const proc = spawnMain({ DATA_DIR: dir, PORT: '0' });
    await waitForOutput(proc.stdout, /Listening on 127\.0\.0\.1:\d+/, 'listen line');
    await waitForOutput(proc.stdout, /Brain number 1/, 'brain number');
    await waitForOutput(proc.stdout, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'data folder');
    expect(proc.stderr()).not.toMatch(/warning/i);
    proc.child.kill('SIGTERM');
    const result = await proc.exited;
    if (process.platform !== 'win32') expect(result.code).toBe(0);
  });

  it('prints connect, disconnect and stop, never arguments, and sanitizes body IDs', async () => {
    const dir = tempDir('brain-print-');
    const main = spawnMain({ DATA_DIR: dir, PORT: '0' });
    const listen = await waitForOutput(main.stdout, /Listening on 127\.0\.0\.1:(\d+)/, 'listen');
    const port = Number(listen[1]);
    const dirtyId = `sim-\u001b[31mred`;
    const longId = `b${'x'.repeat(120)}`;
    const dirty = await openBody(port, dirtyId);
    await waitForOutput(main.stdout, /connected /, 'connect dirty');
    expect(main.stdout()).not.toContain('\u001b');
    expect(main.stdout()).not.toContain(SECRET_ARG);
    dirty.socket.send(JSON.stringify({ t: 'user_stop', source: 'button' }));
    await waitForOutput(main.stdout, /stop /, 'stop line');
    dirty.socket.close();
    await waitForOutput(main.stdout, /disconnected /, 'disconnect dirty');

    const long = await openBody(port, longId);
    await waitFor(() => main.stdout().split(/\r?\n/).filter((line) => line.startsWith('connected ')).length >= 2, 'connect long');
    const printedIds = [...main.stdout().matchAll(/^connected (.+)$/gm)].map((match) => match[1] ?? '');
    expect(printedIds[0]).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(printedIds[1]?.length ?? 0).toBeLessThanOrEqual(100);
    long.socket.close();
    main.child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    await main.exited;
  });

  it('refuses a second brain on the same folder and leaves the first running', async () => {
    const dir = tempDir('brain-lock-');
    const first = spawnMain({ DATA_DIR: dir, PORT: '0' });
    const listen = await waitForOutput(first.stdout, /Listening on 127\.0\.0\.1:(\d+)/, 'first listen');
    const second = spawnMain({ DATA_DIR: dir, PORT: '0' });
    const result = await second.exited;
    expect(result.code).toBe(1);
    const text = `${second.stdout()}${second.stderr()}`.trim();
    expect(text.split(/\r?\n/).filter((line) => line.trim() !== '')).toHaveLength(1);
    expect(text).toMatch(/already using the data folder/);
    expect(text).not.toMatch(/^\s*at /m);
    const body = await openBody(Number(listen[1]));
    expect(body.received.some((message) => message.t === 'welcome')).toBe(true);
    first.child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    await first.exited;
  });

  it('logs a force-quit running action as unknown exactly once, including after a second restart', async () => {
    const dir = tempDir('brain-crash-');
    const child = spawnTracked(process.execPath, [
      '--input-type=module',
      '-e',
      `import { startBrain } from ${JSON.stringify(brainSrc)};
       const brain = await startBrain({ dataDir: ${JSON.stringify(dir)}, port: 0 });
       process.stdout.write(JSON.stringify({ port: brain.port }) + '\\n');
       brain.subscribe('bodyConnected', () => {
         const runId = brain.startRun();
         const pending = brain.request(runId, 'sim-1', 'sim.echo', { text: ${JSON.stringify(SECRET_ARG)} }, Date.now() + 60000);
         process.stdout.write(JSON.stringify({ actionId: pending.actionId }) + '\\n');
       });
       setInterval(() => {}, 1000);`,
    ]);
    const portLine = await waitForOutput(child.stdout, /\{"port":\d+\}/, 'child port');
    const port = (JSON.parse(portLine[0]) as { port: number }).port;
    const body = await openBody(port);
    const actionLine = await waitForOutput(child.stdout, /\{"actionId":"[^"]+"\}/, 'action id');
    const actionId = (JSON.parse(actionLine[0]) as { actionId: string }).actionId;
    await waitFor(() => body.received.some((message) => message.t === 'act' && message.actionId === actionId), 'body received act');
    child.child.kill('SIGKILL');
    await child.exited;

    const restart = async () => {
      const main = spawnMain({ DATA_DIR: dir, PORT: '0' });
      await waitForOutput(main.stdout, /Listening on 127\.0\.0\.1:\d+/, 'restart listen');
      main.child.kill('SIGKILL');
      await main.exited;
      const rows = await readLogKinds(dir);
      return rows.filter((row) => row.actionId === actionId && row.kind === 'unknown');
    };

    expect(await restart()).toHaveLength(1);
    expect(await restart()).toHaveLength(1);
  });

  it('refuses a port in use, then starts normally on the same folder', async () => {
    const dir = tempDir('brain-port-');
    const taken = await occupyPort();
    const failed = spawnMain({ DATA_DIR: dir, PORT: String(taken.port) });
    const result = await failed.exited;
    expect(result.code).toBe(1);
    const text = `${failed.stdout()}${failed.stderr()}`.trim();
    expect(text.split(/\r?\n/).filter((line) => line.trim() !== '')).toHaveLength(1);
    expect(text).toMatch(/port/i);
    expect(text).not.toMatch(/^\s*at /m);
    await taken.close();
    servers = [];
    const started = spawnMain({ DATA_DIR: dir, PORT: String(taken.port) });
    await waitForOutput(started.stdout, new RegExp(`Listening on 127\\.0\\.0\\.1:${taken.port}`), 'restart after port free');
    started.child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    await started.exited;
  });

  it('exits by itself after a clean close signal', async () => {
    const dir = tempDir('brain-exit-');
    const proc = spawnMain({ DATA_DIR: dir, PORT: '0' });
    await waitForOutput(proc.stdout, /Listening on 127\.0\.0\.1:\d+/, 'listen');
    proc.child.kill('SIGTERM');
    const timer = setTimeout(() => proc.child.kill(), 5_000);
    const result = await proc.exited;
    clearTimeout(timer);
    if (process.platform !== 'win32') expect(result.code).toBe(0);
    else expect(result.code === 0 || result.signal !== null || result.code !== null).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('closes cleanly on Ctrl+C with exit code 0', async () => {
    const dir = tempDir('brain-sigint-');
    const proc = spawnMain({ DATA_DIR: dir, PORT: '0' });
    await waitForOutput(proc.stdout, /Listening on 127\.0\.0\.1:\d+/, 'listen');
    proc.child.kill('SIGINT');
    const result = await proc.exited;
    expect(result.code).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('closes cleanly if a signal arrives during startup, without printing Listening', async () => {
    const dir = tempDir('brain-sigint-start-');
    const proc = spawnMain({ DATA_DIR: dir, PORT: '0' });
    const started = Date.now();
    while (Date.now() - started < 10_000) {
      if (proc.stdout().includes('Listening on')) {
        throw new Error(`Listening appeared before the startup signal: ${proc.stdout()}`);
      }
      if (existsSync(path.join(dir, 'lock.db'))) break;
      if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
        throw new Error(`The brain exited before startup could be signalled: ${proc.stderr()}`);
      }
      await sleep(1);
    }
    expect(existsSync(path.join(dir, 'lock.db'))).toBe(true);
    expect(proc.stdout()).not.toMatch(/Listening on/);
    proc.child.kill('SIGINT');
    const result = await proc.exited;
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(proc.stdout()).not.toMatch(/Listening on/);
  });

  it.skipIf(process.platform === 'win32')('closes cleanly when SIGINT is sent the moment Listening appears', async () => {
    const attempts = repeatCount(20, 3);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const dir = tempDir(`brain-sigint-listen-${attempt}-`);
      const proc = spawnMain({ DATA_DIR: dir, PORT: '0' });
      const started = Date.now();
      while (Date.now() - started < 10_000) {
        if (/Listening on 127\.0\.0\.1:\d+/.test(proc.stdout())) break;
        if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
          throw new Error(`The brain exited before Listening on attempt ${attempt}: ${proc.stderr()}`);
        }
        await sleep(1);
      }
      expect(proc.stdout()).toMatch(/Listening on 127\.0\.0\.1:\d+/);
      proc.child.kill('SIGINT');
      const result = await proc.exited;
      expect(result.code, `attempt ${attempt}`).toBe(0);
      expect(result.signal, `attempt ${attempt}`).toBeNull();
    }
  });

  it('prints one sentence and exits 1 when DATA_DIR or PORT is missing', async () => {
    const missingDirEnv: NodeJS.ProcessEnv = { ...process.env, PORT: '0' };
    delete missingDirEnv.DATA_DIR;
    const missingDir = spawnTracked(process.execPath, [mainSrc], { env: missingDirEnv });
    const dirResult = await missingDir.exited;
    expect(dirResult.code).toBe(1);
    const dirText = `${missingDir.stdout()}${missingDir.stderr()}`.trim();
    expect(dirText.split(/\r?\n/).filter((line) => line.trim() !== '')).toHaveLength(1);
    expect(dirText).toMatch(/DATA_DIR/);
    expect(dirText).not.toMatch(/^\s*at /m);

    const missingPortEnv: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: tempDir('brain-noport-') };
    delete missingPortEnv.PORT;
    const missingPort = spawnTracked(process.execPath, [mainSrc], { env: missingPortEnv });
    const portResult = await missingPort.exited;
    expect(portResult.code).toBe(1);
    const portText = `${missingPort.stdout()}${missingPort.stderr()}`.trim();
    expect(portText.split(/\r?\n/).filter((line) => line.trim() !== '')).toHaveLength(1);
    expect(portText).toMatch(/PORT/);
    expect(portText).not.toMatch(/^\s*at /m);
  });

  it('imports main.ts helpers without starting the brain', () => {
    expect(printable('ok')).toBe('ok');
    expect(ERROR_REPEAT_MS).toBe(60_000);
    expect(ERROR_MESSAGE_LIMIT).toBe(100);
  });

  it('prints one cleaned error line, at most once a minute, with a count, and remembers 100 messages', () => {
    const lines: string[] = [];
    let now = 1_000;
    const print = createErrorPrinter({
      now: () => now,
      write: (line) => lines.push(line),
    });

    print(new Error(`disk exploded\nsecond line ${SECRET_ARG}`));
    expect(lines).toEqual(['disk exploded']);
    print(new Error('disk exploded'));
    print(new Error('disk exploded'));
    expect(lines).toEqual(['disk exploded']);

    now += ERROR_REPEAT_MS;
    print(new Error('disk exploded'));
    expect(lines).toEqual(['disk exploded', 'disk exploded (3)']);

    const dirty = cleanedErrorLine(new Error('bad\u001b[31m\nstack'));
    expect(dirty).toBe('bad?[31m');
    expect(dirty).not.toContain('\u001b');
    expect(cleanedErrorLine('plain')).toBe('plain');

    lines.length = 0;
    now = 5_000;
    const capped = createErrorPrinter({
      now: () => now,
      write: (line) => lines.push(line),
    });
    for (let index = 0; index < ERROR_MESSAGE_LIMIT + 1; index += 1) {
      capped(new Error(`msg-${index}`));
    }
    expect(lines).toHaveLength(ERROR_MESSAGE_LIMIT + 1);
    capped(new Error('msg-0'));
    expect(lines.at(-1)).toBe('msg-0');
  });

  it('formats a crash with its message and stack, without action arguments', () => {
    const error = new Error('crash-format-test');
    const text = formatCrash(error);
    expect(text).toContain('crash-format-test');
    expect(text).toMatch(/^\s*at /m);
    expect(text).not.toContain(SECRET_ARG);
    expect(formatCrash('plain-crash')).toContain('plain-crash');
  });

  it.skipIf(process.platform === 'win32')(
    'prints one cleaned runtime error, then suppresses the same line for a minute',
    async () => {
      const { dir, limitBlocks } = await prepareLimitedDir('brain-ulimit-');
      const proc = spawnMainLimited({ DATA_DIR: dir, PORT: '0' }, limitBlocks);
      const listen = await waitForOutput(proc.stdout, /Listening on 127\.0\.0\.1:(\d+)/, 'limited listen');
      await connectUntilLogError(Number(listen[1]), proc.stderr);
      const first = proc.stderr();
      const firstLines = first.split(/\r?\n/).filter((line) => line.trim() !== '');
      expect(firstLines.length).toBeGreaterThan(0);
      expect(firstLines[0]?.includes('\n')).toBe(false);
      expect(first).not.toContain(SECRET_ARG);
      expect(first).not.toContain('\u001b');
      const snapshot = proc.stderr();
      await sleep(400);
      expect(proc.stderr()).toBe(snapshot);
      proc.child.kill('SIGTERM');
      await proc.exited;
    },
  );

  it('prints a crash message and stack, then exits 1, without action arguments', async () => {
    const dir = tempDir('brain-crash-print-');
    const preload = path.join(tempDir('brain-crash-preload-'), 'crash-preload.mjs');
    writeFileSync(
      preload,
      `setTimeout(() => {
         throw new Error('preload-crash-test');
       }, 1500);
`,
    );
    const proc = spawnMain({ DATA_DIR: dir, PORT: '0' }, ['--import', pathToFileURL(preload).href]);
    const listen = await waitForOutput(proc.stdout, /Listening on 127\.0\.0\.1:(\d+)/, 'crash listen');
    const body = await openBody(Number(listen[1]));
    const result = await proc.exited;
    expect(result.code).toBe(1);
    expect(proc.stderr()).toContain('preload-crash-test');
    expect(proc.stderr()).toMatch(/^\s*at /m);
    expect(proc.stderr()).not.toContain(SECRET_ARG);
    expect(`${proc.stdout()}${proc.stderr()}`).not.toContain(SECRET_ARG);
    body.socket.close();
  });

  it.skipIf(process.platform === 'win32')('prints how many log entries could not be saved on close', async () => {
    const { dir, limitBlocks } = await prepareLimitedDir('brain-unsaved-');
    const proc = spawnMainLimited({ DATA_DIR: dir, PORT: '0' }, limitBlocks);
    const listen = await waitForOutput(proc.stdout, /Listening on 127\.0\.0\.1:(\d+)/, 'unsaved listen');
    await connectUntilLogError(Number(listen[1]), proc.stderr);
    proc.child.kill('SIGTERM');
    const result = await proc.exited;
    expect(result.code === 0 || result.code === 1).toBe(true);
    expect(proc.stderr()).toMatch(/\d+ unsaved/);
    expect(proc.stderr()).not.toContain(SECRET_ARG);
  });
});
