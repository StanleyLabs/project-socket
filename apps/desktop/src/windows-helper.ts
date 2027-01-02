// One long-running Windows helper. Restarts after a crash or hang.
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('./helper.ps1', import.meta.url));
const READY_MS = 8_000;

export type HelperReply = Record<string, unknown>;

type Pending = {
  resolve: (value: HelperReply) => void;
  reject: (error: Error) => void;
};

export type WindowsHelper = {
  start(): Promise<void>;
  ask(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<HelperReply>;
  stop(): void;
};

function isHangOrCrash(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /hung|ended|restarted|not running|did not start/i.test(message);
}

export function createWindowsHelper(script = HELPER): WindowsHelper {
  let child: ChildProcess | undefined;
  let buffer = '';
  let nextId = 1;
  let ready: Promise<void> | undefined;
  let readyWait: { resolve: () => void; reject: (error: Error) => void } | undefined;
  let tail: Promise<void> = Promise.resolve();
  const pending = new Map<number, Pending>();

  const failAll = (why: string) => {
    for (const waiter of pending.values()) waiter.reject(new Error(why));
    pending.clear();
    readyWait?.reject(new Error(why));
    readyWait = undefined;
  };

  const onLine = (line: string) => {
    try {
      const message = JSON.parse(line) as { id?: number; result?: HelperReply; error?: string; event?: string };
      if (message.event === 'ready') {
        readyWait?.resolve();
        readyWait = undefined;
        return;
      }
      if (typeof message.id !== 'number') return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error));
      else waiter.resolve(message.result ?? {});
    } catch {
      // Ignore lines that are not JSON.
    }
  };

  const spawnHelper = () => {
    const next = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = next;
    buffer = '';
    next.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line === '') continue;
        onLine(line);
      }
    });
    next.once('exit', () => {
      if (child === next) {
        child = undefined;
        ready = undefined;
      }
      failAll('The Windows helper ended');
    });
    next.once('error', (error) => {
      if (child === next) {
        child = undefined;
        ready = undefined;
      }
      failAll(error.message);
    });
    return next;
  };

  const ensure = async () => {
    if (child && ready) {
      await ready;
      return;
    }
    spawnHelper();
    ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        readyWait = undefined;
        reject(new Error('The Windows helper did not start.'));
      }, READY_MS);
      readyWait = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
    await ready;
  };

  const restart = async () => {
    const current = child;
    child = undefined;
    ready = undefined;
    failAll('The Windows helper restarted');
    try {
      current?.kill();
    } catch {
      // Already gone.
    }
    await ensure();
  };

  const askOnce = async (cmd: string, args: Record<string, unknown>, timeoutMs: number) => {
    await ensure();
    const id = nextId;
    nextId += 1;
    const current = child;
    if (!current?.stdin) throw new Error('The Windows helper is not running.');
    try {
      return await new Promise<HelperReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('The Windows helper hung'));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        current.stdin!.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
      });
    } catch (error) {
      if (isHangOrCrash(error)) {
        try {
          await restart();
        } catch {
          // The waiting step is still refused if restart fails.
        }
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  };

  return {
    async start() {
      if (process.platform !== 'win32') return;
      await ensure();
    },
    ask(cmd, args = {}, timeoutMs = 2_000) {
      const run = tail.then(() => askOnce(cmd, args, timeoutMs));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    stop() {
      const current = child;
      child = undefined;
      ready = undefined;
      failAll('The Windows helper ended');
      if (!current) return;
      try {
        current.stdin?.write('stop\n');
      } catch {
        // Already gone.
      }
      current.kill();
    },
  };
}

let shared: WindowsHelper | undefined;

export function getWindowsHelper(): WindowsHelper {
  shared ??= createWindowsHelper();
  return shared;
}

export function stopSharedWindowsHelper(): void {
  shared?.stop();
  shared = undefined;
}
