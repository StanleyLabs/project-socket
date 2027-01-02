// Throwaway Cua Driver 0.90.0 client. Foreground delivery only.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

export const DRIVER_VERSION = '0.90.0';

export type ToolResult = {
  ok: boolean;
  text: string;
  data: Record<string, unknown>;
  raw: unknown;
};

export type WindowBind = {
  pid: number;
  windowId: number;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function defaultDriverPath(): string {
  const configured = process.env['CUA_DRIVER']?.trim();
  if (configured) return configured;
  if (process.platform === 'win32') {
    return path.join(
      process.env['LOCALAPPDATA'] ?? '',
      'driver-speedtest',
      'cua',
      'cua-driver-rs-0.90.0-windows-x86_64-cli',
      'cua-driver.exe',
    );
  }
  if (process.platform === 'darwin') {
    return '/Applications/CuaDriver.app/Contents/MacOS/cua-driver';
  }
  return 'cua-driver';
}

function writeManifest(file: string, window: WindowBind): void {
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 3,
        expires_after: '8h',
        idle_timeout: '2h',
        allow: {
          tools: [
            'active_context',
            'list_windows',
            'bring_to_front',
            'get_window_state',
            'click',
            'type_text',
            'press_key',
            'screen_lock',
          ],
        },
        resources: {
          apps: [],
          desktop: {
            display: true,
            windows: [{ pid: window.pid, window_id: window.windowId }],
          },
        },
      },
      null,
      1,
    )}\n`,
  );
}

export class Driver {
  readonly child: ChildProcess;
  readonly pid: number;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private stderr = '';
  private dead: string | null = null;
  private readonly manifestFolder: string;

  constructor(executable: string, window: WindowBind) {
    if (!existsSync(executable)) throw new Error(`Cua Driver ${DRIVER_VERSION} is missing at ${executable}`);
    this.manifestFolder = mkdtempSync(path.join(os.tmpdir(), 'cua-fg-'));
    const manifest = path.join(this.manifestFolder, 'manifest.json');
    writeManifest(manifest, window);
    this.child = spawn(executable, ['mcp', '--direct', '--foreground'], {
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
    if (this.child.pid === undefined) throw new Error('Cua Driver did not start');
    this.pid = this.child.pid;
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000);
    });
    this.child.stdin?.on('error', () => {});
    const fail = (why: string) => {
      this.dead = `${why} ${this.stderr}`.trim();
      for (const waiter of this.pending.values()) waiter.reject(new Error(this.dead));
      this.pending.clear();
    };
    this.child.on('error', (error) => fail(error.message));
    this.child.on('exit', (code) => fail(`driver exited (${code})`));
    if (this.child.stdout) {
      createInterface({ input: this.child.stdout }).on('line', (line) => {
        let msg: { id?: number; method?: string; result?: unknown; error?: { message?: string } };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          return;
        }
        if (msg.method) {
          if (msg.id !== undefined) this.send({ id: msg.id, result: {} });
          return;
        }
        if (msg.id === undefined) return;
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message ?? 'driver error'));
        else waiter.resolve(msg.result);
      });
    }
  }

  private send(msg: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const id = this.nextId;
    this.nextId += 1;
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
      this.send({ id, method, params });
    });
  }

  async init(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'foreground-spike', version: DRIVER_VERSION },
    });
    this.send({ method: 'notifications/initialized' });
  }

  async call(name: string, args: unknown, timeoutMs?: number): Promise<ToolResult> {
    const raw = asRecord(await this.request('tools/call', { name, arguments: args }, timeoutMs));
    const content = Array.isArray(raw['content']) ? raw['content'] : [];
    const text = content
      .filter((part) => asRecord(part)['type'] === 'text')
      .map((part) => {
        const value = asRecord(part)['text'];
        return typeof value === 'string' ? value : '';
      })
      .join('\n');
    let data = asRecord(raw['structuredContent']);
    if (Object.keys(data).length === 0) {
      try {
        data = asRecord(JSON.parse(text) as unknown);
      } catch {
        data = {};
      }
    }
    return { ok: raw['isError'] !== true, text, data, raw };
  }

  gone(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  alive(): boolean {
    return this.dead === null && !this.gone();
  }

  end(): void {
    if (!this.gone()) this.child.kill();
    try {
      rmSync(this.manifestFolder, { recursive: true, force: true });
    } catch {
      // A leftover temp folder must not hide the stop.
    }
  }

  waitExit(ms: number): Promise<void> {
    if (this.gone()) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export async function startDriver(window: WindowBind, executable = defaultDriverPath()): Promise<Driver> {
  const driver = new Driver(executable, window);
  try {
    await driver.init();
    return driver;
  } catch (error) {
    driver.end();
    throw error;
  }
}
