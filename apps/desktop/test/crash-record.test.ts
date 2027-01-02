import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearLeftovers, readCrashRecord, writeCrashRecord } from '../src/crash-record.ts';
import { liveProcessTools, readProcess } from '../src/process-info.ts';
import { stopSharedWindowsHelper } from '../src/windows-helper.ts';

let temps: string[] = [];

afterEach(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
  stopSharedWindowsHelper();
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'crash-record-'));
  temps.push(dir);
  return dir;
}

describe('crash record', () => {
  it('stores action IDs and driver identity, never note text', () => {
    const dir = tempDir();
    writeCrashRecord(dir, {
      actionIds: ['act-1'],
      pid: 4242,
      program: 'cua-driver.exe',
      startTime: 1_800_000_000_000,
    });
    const raw = readFileSync(path.join(dir, 'running.json'), 'utf8');
    expect(raw).toContain('act-1');
    expect(raw).toContain('4242');
    expect(raw).not.toContain('milk and eggs');
    expect(readCrashRecord(dir)).toEqual({
      actionIds: ['act-1'],
      pid: 4242,
      program: 'cua-driver.exe',
      startTime: 1_800_000_000_000,
    });
  });

  it('does not end a leftover whose start time differs', async () => {
    const dir = tempDir();
    writeCrashRecord(dir, {
      actionIds: ['act-1'],
      pid: 4242,
      program: 'cua-driver.exe',
      startTime: 100,
    });
    const ended: number[] = [];
    await clearLeftovers(dir, {
      readProcess(pid) {
        return pid === 4242 ? { program: 'cua-driver.exe', startTime: 200 } : undefined;
      },
      endProcess(pid) {
        ended.push(pid);
      },
    });
    expect(ended).toEqual([]);
  });

  it('ends leftovers that match and clears the record on start', async () => {
    const dir = tempDir();
    writeCrashRecord(dir, {
      actionIds: ['act-1'],
      pid: 4242,
      program: 'cua-driver.exe',
      startTime: 100,
    });
    const ended: number[] = [];
    await clearLeftovers(dir, {
      readProcess(pid) {
        return pid === 4242 ? { program: 'cua-driver.exe', startTime: 100 } : undefined;
      },
      endProcess(pid) {
        ended.push(pid);
      },
    });
    expect(ended).toEqual([4242]);
    expect(readCrashRecord(dir)).toBeUndefined();
  });

  it('reads the current process with real lookup', async () => {
    const live = await readProcess(process.pid);
    expect(live?.program.toLowerCase()).toMatch(/node/);
    expect(live?.startTime).toEqual(expect.any(Number));
    expect((await liveProcessTools().readProcess(process.pid))?.program).toBe(live?.program);
  });
});
