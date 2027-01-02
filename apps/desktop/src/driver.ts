// Cua Driver adapter. This is the only desktop file that starts the real driver.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AllowedWindow, Driver } from './fake-driver.ts';

export type { AllowedWindow, Driver };

export const DRIVER_VERSION = '0.90.0';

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

function executablePath(explicit?: string): string {
  const configured = explicit?.trim() || process.env['CUA_DRIVER']?.trim();
  return configured && configured !== '' ? configured : DEFAULT_EXE;
}

function spawnDriver(executable: string, manifest: string) {
  const script = executable.endsWith('.mjs') || executable.endsWith('.js');
  return spawn(script ? process.execPath : executable, script ? [executable, 'mcp', '--direct', '--text-only'] : ['mcp', '--direct', '--text-only'], {
    stdio: ['pipe', 'pipe', 'pipe'],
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

class CuaDriver implements Driver {
  private child: ChildProcess | undefined;
  private startedAt: number | undefined;
  private window: AllowedWindow | undefined;
  private nextId = 1;
  private buffer = '';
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
    const child = spawnDriver(this.executable, manifest);
    this.child = child;
    this.window = window;
    this.startedAt = Date.now();
    child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk.toString('utf8')));
    child.once('exit', () => {
      this.child = undefined;
    });
    await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'socket-desktop', version: DRIVER_VERSION },
    });
    this.notify('notifications/initialized', {});
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.window = undefined;
    if (!child) return;
    child.kill();
  }

  gone(): boolean {
    return this.child === undefined || this.child.killed || this.child.exitCode !== null;
  }

  typed(): string[] {
    return [];
  }

  async typeText(text: string): Promise<void> {
    if (!this.window) throw new Error('The driver is not running.');
    await this.rpc('tools/call', {
      name: 'type_text',
      arguments: { pid: this.window.pid, window_id: this.window.windowId, text },
    });
  }

  async pressKey(key: string): Promise<void> {
    if (!this.window) throw new Error('The driver is not running.');
    await this.rpc('tools/call', {
      name: 'press_key',
      arguments: { pid: this.window.pid, window_id: this.window.windowId, key },
    });
  }

  pid(): number | undefined {
    return this.child?.pid;
  }

  program(): string {
    return path.basename(this.executable);
  }

  startTime(): number | undefined {
    return this.startedAt;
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
        else waiter.resolve(message.result);
      } catch {
        // Ignore lines that are not JSON-RPC.
      }
    }
  }

  private notify(method: string, params: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private rpc(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const child = this.child;
    if (!child?.stdin) return Promise.reject(new Error('The driver is not running.'));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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
