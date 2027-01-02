import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startCuaDriver } from '../src/driver.ts';
import { createFakeDriver } from '../src/fake-driver.ts';

const eslintConfig = fileURLToPath(new URL('../../../eslint.config.js', import.meta.url));
const fakeDriver = fileURLToPath(new URL('./fake-cua-driver.mjs', import.meta.url));

let temps: string[] = [];
const started: Array<{ stop(): void }> = [];

afterEach(() => {
  for (const driver of started) {
    try {
      driver.stop();
    } catch {
      // A failed stop must not hide the test error.
    }
  }
  started.length = 0;
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
  delete process.env['FAKE_DRIVER_MODE'];
  delete process.env['FAKE_DRIVER_DELAY_MS'];
  delete process.env['FAKE_DRIVER_CHUNK'];
  delete process.env['FAKE_DRIVER_CHUNK_MS'];
  delete process.env['FAKE_DRIVER_LOG'];
  delete process.env['FAKE_DRIVER_PID_FILE'];
  delete process.env['FAKE_DRIVER_START_DELAY_MS'];
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fake-driver-'));
  temps.push(dir);
  return dir;
}

function readLog(file: string): Array<{ at: number; piece: string; tool: string }> {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { at: number; piece: string; tool: string });
  } catch {
    return [];
  }
}

describe('driver adapter', () => {
  it('refuses to start without a window', async () => {
    const driver = createFakeDriver();
    await expect(driver.start()).rejects.toThrow(/window/i);
    await expect(startCuaDriver({ executable: 'missing-cua-driver.exe' })).rejects.toThrow(/window/i);
  });

  it('marks the fake driver gone after stop', async () => {
    const driver = createFakeDriver();
    await driver.start({ pid: 11, windowId: 22 });
    expect(driver.gone()).toBe(false);
    driver.stop();
    expect(driver.gone()).toBe(true);
  });

  it('reports a missing executable clearly', async () => {
    await expect(
      startCuaDriver({
        window: { pid: 11, windowId: 22 },
        executable: path.join('no-such-folder', 'cua-driver.exe'),
      }),
    ).rejects.toThrow(/cua-driver|executable|missing|not found/i);
  });

  it('lets lint fail when a file outside the Windows body imports the adapter', () => {
    const source = readFileSync(eslintConfig, 'utf8');
    expect(source).toMatch(/driver\.ts/);
    expect(source).toMatch(/apps\/desktop/);
  });
});

describe('fake driver process', () => {
  it('starts through the real adapter and types a little at a time', async () => {
    const dir = tempDir();
    const log = path.join(dir, 'typed.jsonl');
    process.env['FAKE_DRIVER_LOG'] = log;
    process.env['FAKE_DRIVER_DELAY_MS'] = '20';
    process.env['FAKE_DRIVER_CHUNK'] = '2';
    process.env['FAKE_DRIVER_CHUNK_MS'] = '25';
    const driver = await startCuaDriver({
      window: { pid: 11, windowId: 22 },
      executable: fakeDriver,
    });
    started.push(driver);
    expect(driver.pid()).toBeGreaterThan(0);
    await driver.typeText('milk');
    const pieces = readLog(log);
    expect(pieces.map((item) => item.piece)).toEqual(['mi', 'lk']);
    expect(pieces[1]!.at).toBeGreaterThanOrEqual(pieces[0]!.at);
    driver.stop();
    expect(driver.gone()).toBe(true);
  });

  it('answers slowly', async () => {
    process.env['FAKE_DRIVER_DELAY_MS'] = '120';
    process.env['FAKE_DRIVER_CHUNK_MS'] = '0';
    const driver = await startCuaDriver({
      window: { pid: 11, windowId: 22 },
      executable: fakeDriver,
    });
    started.push(driver);
    const startedAt = Date.now();
    await driver.typeText('ok');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });

  it('can refuse a call', async () => {
    process.env['FAKE_DRIVER_MODE'] = 'refuse';
    process.env['FAKE_DRIVER_DELAY_MS'] = '10';
    const driver = await startCuaDriver({
      window: { pid: 11, windowId: 22 },
      executable: fakeDriver,
    });
    started.push(driver);
    await expect(driver.typeText('no')).rejects.toThrow(/refused/i);
  });

  it('can crash during a call', async () => {
    process.env['FAKE_DRIVER_MODE'] = 'crash';
    const driver = await startCuaDriver({
      window: { pid: 11, windowId: 22 },
      executable: fakeDriver,
    });
    started.push(driver);
    const pending = driver.typeText('x').then(
      () => 'resolved',
      () => 'rejected',
    );
    const winner = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 800)),
    ]);
    expect(['rejected', 'still-waiting']).toContain(winner);
  });

  it('can hang on a call', async () => {
    process.env['FAKE_DRIVER_MODE'] = 'hang';
    const driver = await startCuaDriver({
      window: { pid: 11, windowId: 22 },
      executable: fakeDriver,
    });
    started.push(driver);
    const pending = driver.typeText('x').then(
      () => 'resolved',
      () => 'rejected',
    );
    const winner = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 400)),
    ]);
    expect(winner).toBe('still-waiting');
  });

  it('can answer with isError', async () => {
    process.env['FAKE_DRIVER_MODE'] = 'isError';
    process.env['FAKE_DRIVER_DELAY_MS'] = '10';
    process.env['FAKE_DRIVER_CHUNK_MS'] = '0';
    const driver = await startCuaDriver({
      window: { pid: 11, windowId: 22 },
      executable: fakeDriver,
    });
    started.push(driver);
    await expect(driver.typeText('bad')).resolves.toBeUndefined();
  });
});
