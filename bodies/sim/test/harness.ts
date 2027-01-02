// Shared end-to-end harness: real brain, real sim, real sockets.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrain, type Brain } from '../../../apps/brain/src/brain.ts';
import { ActionLogError, type ActionLog, type NewLogEntry } from '../../../apps/brain/src/log/action-log.ts';
import type { BrainEventMap, BrainEventName } from '../../../apps/brain/src/events/events.ts';
import { BRAIN_NUMBER_FILE } from '../src/brain-number.ts';
import { startSimClient, type ClientSwitches, type SimClient } from '../src/client.ts';
import { RECORD_NAME } from '../src/executor.ts';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const brainMain = fileURLToPath(new URL('../../../apps/brain/src/main.ts', import.meta.url));
const simMain = fileURLToPath(new URL('../src/main.ts', import.meta.url));

export const STOP_LIMIT_MS = 500;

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
const cleanups: Array<() => Promise<void> | void> = [];

export function tempDir(prefix = 'e2e-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function recordPath(stateDir: string): string {
  return path.join(stateDir, RECORD_NAME);
}

export function readRecord(stateDir: string): { actionId: string; capability: string } | undefined {
  const file = recordPath(stateDir);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as { actionId: string; capability: string };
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
  return {
    entries,
    wrapLog(log: ActionLog) {
      return {
        append(entry: NewLogEntry) {
          const saved = log.append(entry);
          entries.push({ ...entry, seq: saved.seq });
          return saved;
        },
        appendMany(list: NewLogEntry[]) {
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

export async function startTestBrain(options?: {
  dir?: string;
  port?: number;
  wrapLog?: (log: ActionLog) => { append(entry: NewLogEntry): { seq: number }; appendMany(entries: NewLogEntry[]): { seq: number }[] };
}): Promise<Brain> {
  const brain = await startBrain({
    dataDir: options?.dir ?? tempDir('brain-'),
    port: options?.port ?? 0,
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
  const watcher = watch(stateDir, () => {
    waiter.ping();
  });
  cleanups.push(() => {
    watcher.close();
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
