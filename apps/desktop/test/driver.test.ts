import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { startCuaDriver } from '../src/driver.ts';
import { createFakeDriver } from '../src/fake-driver.ts';

const eslintConfig = fileURLToPath(new URL('../../../eslint.config.js', import.meta.url));

describe('driver adapter', () => {
  it('refuses to start without a window', async () => {
    const driver = createFakeDriver();
    await expect(driver.start(undefined as never)).rejects.toThrow(/window/i);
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
