import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeHarness,
  readRecord,
  recordPath,
  startFakeBrainWithoutClock,
  startTestSim,
  tempDir,
  waitForRecord,
} from './harness.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: () => ({
      close() {},
    }),
  };
});

afterEach(async () => {
  await closeHarness();
});

describe('harness waits', () => {
  it('finds a record even when the watcher never reports', async () => {
    const stateDir = tempDir('watch-silent-');
    mkdirSync(stateDir, { recursive: true });
    const pending = waitForRecord(stateDir, 'act-silent', 500);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    writeFileSync(recordPath(stateDir), JSON.stringify({ actionId: 'act-silent', capability: 'sim.wait' }));
    await pending;
    expect(existsSync(recordPath(stateDir))).toBe(true);
  });

  it('notices a state file even when the watcher never reports', async () => {
    const fake = await startFakeBrainWithoutClock();
    const stateDir = tempDir('watch-silent-sim-');
    const sim = startTestSim({ url: fake.url, bodyId: 'sim-1', stateDir });
    const marker = path.join(stateDir, 'marker');
    const pending = sim.wait(() => existsSync(marker), 'silent marker', 500);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    writeFileSync(marker, 'ready');
    await pending;
    expect(existsSync(marker)).toBe(true);
  });

  it('treats a missing or replaced record as not there yet', () => {
    const stateDir = tempDir('record-race-');
    mkdirSync(stateDir, { recursive: true });
    expect(readRecord(stateDir)).toBeUndefined();
    writeFileSync(recordPath(stateDir), '{');
    expect(readRecord(stateDir)).toBeUndefined();
    rmSync(recordPath(stateDir), { force: true });
    mkdirSync(recordPath(stateDir));
    expect(readRecord(stateDir)).toBeUndefined();
  });
});
