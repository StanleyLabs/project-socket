// Cua Driver adapter. This is the only desktop file that starts the real driver.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AllowedWindow, Driver } from './fake-driver.ts';
import { readProcess } from './process-info.ts';

export type { AllowedWindow, Driver };

export const DRIVER_VERSION = '0.90.0';
export const DRIVER_CALL_MS = 60_000;
export const DRIVER_WINDOW_MS = 5_000;
export const DRIVER_STEPS_MS = 30_000;

const DEFAULT_EXE = path.join(
  process.env['LOCALAPPDATA'] ?? '',
  'driver-speedtest',
  'cua',
  'cua-driver-rs-0.90.0-windows-x86_64-cli',
  'cua-driver.exe',
);

export type StartCuaDriverOptions = {
  window?: AllowedWindow;
  executable?: string;
};

export type DriverStep = {
  tool: string;
  args: Record<string, unknown>;
};

function executablePath(explicit?: string): string {
  const configured = explicit?.trim() || process.env['CUA_DRIVER']?.trim();
  return configured && configured !== '' ? configured : DEFAULT_EXE;
}

function spawnDriver(executable: string, manifest: string) {
  const script = executable.endsWith('.mjs') || executable.endsWith('.js');
  return spawn(script ? process.execPath : executable, script ? [executable, 'mcp', '--direct', '--text-only'] : ['mcp', '--direct', '--text-only'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false',
      CUA_TELEMETRY: '0',
      CUA_DRIVER_RS_UPDATE_CHECK: 'false',
      CUA_DRIVER_PERMISSION_MODE: 'bounded',
      CUA_DRIVER_CAPABILITY_MANIFEST_FILE: manifest,
      CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED: '1',
    },
  });
}

function writeManifest(window: AllowedWindow): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'cua-manifest-'));
  const file = path.join(folder, 'manifest.json');
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 3,
        expires_after: '8h',
        idle_timeout: '2h',
        allow: { tools: ['get_window_state', 'run_steps', 'click', 'type_text', 'set_value', 'press_key'] },
        resources: {
          apps: [],
          desktop: {
            display: false,
            windows: [{ pid: window.pid, window_id: window.windowId }],
          },
        },
      },
      null,
      1,
    )}\n`,
  );
  return file;
}

function timeoutFor(method: string, params: unknown): number {
  if (method === 'tools/call' && params !== null && typeof params === 'object') {
    const name = (params as { name?: unknown }).name;
    if (name === 'get_window_state') return DRIVER_WINDOW_MS;
    if (name === 'run_steps') return DRIVER_STEPS_MS;
  }
  return DRIVER_CALL_MS;
}

function isErrorResult(result: unknown): boolean {
  return result !== null && typeof result === 'object' && (result as { isError?: unknown }).isError === true;
}

class CuaDriver implements Driver {
  private child: ChildProcess | undefined;
  private startedAt: number | undefined;
  private programName = '';
  private window: AllowedWindow | undefined;
  private manifestFolder: string | undefined;
  private nextId = 1;
  private buffer = '';
  private dead: string | undefined;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly executable: string;

  constructor(executable: string) {
    this.executable = executable;
  }

  async start(window?: AllowedWindow): Promise<void> {
    if (!window || !Number.isInteger(window.pid) || !Number.isInteger(window.windowId)) {
      throw new Error('Starting the driver without a window is an error.');
    }
    if (!existsSync(this.executable)) {
      throw new Error(`The Cua Driver executable is missing: ${this.executable}`);
    }
    const manifest = writeManifest(window);
    this.manifestFolder = path.dirname(manifest);
    const child = spawnDriver(this.executable, manifest);
    this.child = child;
    this.window = window;
    this.dead = undefined;
    child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk.toString('utf8')));
    child.stdin?.on('error', () => {});
    const fail = (why: string) => {
      this.failAll(why);
      this.child = undefined;
    };
    child.once('error', (error) => fail(error.message));
    child.once('exit', (code) => fail(`The driver process ended (${code})`));
    try {
      await this.rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'socket-desktop', version: DRIVER_VERSION },
      });
      this.notify('notifications/initialized', {});
      const live = child.pid !== undefined ? await readProcess(child.pid) : undefined;
      this.startedAt = live?.startTime;
      this.programName = live?.program ?? path.basename(this.executable);
    } catch (error) {
      this.stop();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  stop(): void {
    const child = this.child;
    this.failAll('The driver process ended');
    this.child = undefined;
    this.window = undefined;
    this.deleteManifest();
    if (!child) return;
    child.kill();
  }

  private deleteManifest(): void {
    const folder = this.manifestFolder;
    this.manifestFolder = undefined;
    if (!folder) return;
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      // A leftover temp folder must not block stop.
    }
  }

  gone(): boolean {
    return this.dead !== undefined || this.child === undefined || this.child.exitCode !== null;
  }

  typed(): string[] {
    return [];
  }

  async typeText(text: string): Promise<void> {
    if (!this.window) throw new Error('The driver is not running.');
    await this.call('type_text', {
      pid: this.window.pid,
      window_id: this.window.windowId,
      text,
      foreground_fallback: false,
    });
  }

  async pressKey(key: string): Promise<void> {
    if (!this.window) throw new Error('The driver is not running.');
    await this.call('press_key', {
      pid: this.window.pid,
      window_id: this.window.windowId,
      key,
      foreground_fallback: false,
    });
  }

  async runSteps(steps: DriverStep[]): Promise<void> {
    if (!this.window) throw new Error('The driver is not running.');
    await this.call('run_steps', {
      pid: this.window.pid,
      window_id: this.window.windowId,
      steps,
      foreground_fallback: false,
    });
  }

  pid(): number | undefined {
    return this.child?.pid;
  }

  program(): string {
    return this.programName || path.basename(this.executable);
  }

  startTime(): number | undefined {
    return this.startedAt;
  }

  private failAll(why: string): void {
    this.dead = why;
    for (const waiter of this.pending.values()) waiter.reject(new Error(why));
    this.pending.clear();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === '') continue;
      try {
        const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (typeof message.id !== 'number') continue;
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? 'Cua Driver call failed'));
        else if (isErrorResult(message.result)) waiter.reject(new Error('Cua Driver reported isError'));
        else waiter.resolve(message.result);
      } catch {
        // Ignore lines that are not JSON-RPC.
      }
    }
  }

  private notify(method: string, params: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private async call(name: string, args: unknown): Promise<void> {
    await this.rpc('tools/call', { name, arguments: args });
  }

  private rpc(method: string, params: unknown): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const id = this.nextId;
    this.nextId += 1;
    const child = this.child;
    if (!child?.stdin) return Promise.reject(new Error('The driver is not running.'));
    const timeoutMs = timeoutFor(method, params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
}

export function createCuaDriver(executable?: string): Driver {
  return new CuaDriver(executablePath(executable));
}

export async function startCuaDriver(options: StartCuaDriverOptions = {}): Promise<Driver> {
  if (!options.window) throw new Error('Starting the driver without a window is an error.');
  const driver = createCuaDriver(options.executable);
  await driver.start(options.window);
  return driver;
}
