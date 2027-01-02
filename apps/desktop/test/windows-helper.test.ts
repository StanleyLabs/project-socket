import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWindowsHelper, getWindowsHelper, stopSharedWindowsHelper } from '../src/windows-helper.ts';
import { readProcess } from '../src/process-info.ts';

const windows = process.platform === 'win32';
let temps: string[] = [];
const helpers: Array<{ stop(): void }> = [];

afterEach(() => {
  for (const helper of helpers) helper.stop();
  helpers.length = 0;
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
  stopSharedWindowsHelper();
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'windows-helper-'));
  temps.push(dir);
  return dir;
}

describe.skipIf(!windows)('windows helper', () => {
  it('looks up the current process without starting PowerShell for each question', async () => {
    const helper = getWindowsHelper();
    helpers.push(helper);
    await helper.start();
    const first = await helper.ask('process', { pid: process.pid });
    const second = await helper.ask('process', { pid: process.pid });
    expect(first['ok']).toBe(true);
    expect(second['startTime']).toBe(first['startTime']);
    const live = await readProcess(process.pid);
    expect(live?.program.toLowerCase()).toMatch(/node/);
  });

  it('matches a Notepad title exactly, so a.txt never matches banana.txt', async () => {
    const helper = getWindowsHelper();
    helpers.push(helper);
    await helper.start();
    await expect(helper.ask('titleMatch', { title: 'banana.txt - Notepad', name: 'a.txt' })).resolves.toMatchObject({
      ok: true,
      match: false,
    });
    await expect(helper.ask('titleMatch', { title: 'a.txt - Notepad', name: 'a.txt' })).resolves.toMatchObject({
      ok: true,
      match: true,
    });
    await expect(helper.ask('titleMatch', { title: '*a.txt - Notepad', name: 'a.txt' })).resolves.toMatchObject({
      ok: true,
      match: true,
    });
  });

  it('looks up the installed Notepad without inventing values', async () => {
    const helper = getWindowsHelper();
    helpers.push(helper);
    const reply = await helper.ask('lookup', {}, 5_000);
    expect(reply['ok']).toBe(true);
    if (typeof reply['packageFamily'] === 'string') {
      expect(reply['packageFamily']).toMatch(/WindowsNotepad/i);
    }
    if (typeof reply['path'] === 'string') {
      expect(reply['path'].toLowerCase()).toContain('notepad.exe');
    }
  });

  it('refuses only the waiting step after a crash, then restarts', async () => {
    const dir = tempDir();
    const script = path.join(dir, 'crash.ps1');
    writeFileSync(
      script,
      [
        '[Console]::Out.WriteLine(\'{"event":"ready"}\')',
        '[Console]::Out.Flush()',
        '$null = [Console]::In.ReadLine()',
        'exit 1',
        '',
      ].join('\n'),
    );
    const helper = createWindowsHelper(script);
    helpers.push(helper);
    await helper.start();
    await expect(helper.ask('process', { pid: process.pid }, 2_000)).rejects.toThrow(/ended|restarted|hung/i);
    await expect(helper.ask('process', { pid: process.pid }, 2_000)).rejects.toThrow(/ended|restarted|hung/i);
  });

  it('refuses only the waiting step after a hang, then restarts', async () => {
    const dir = tempDir();
    const script = path.join(dir, 'hang.ps1');
    writeFileSync(
      script,
      [
        '[Console]::Out.WriteLine(\'{"event":"ready"}\')',
        '[Console]::Out.Flush()',
        'while ($true) { Start-Sleep -Seconds 1 }',
        '',
      ].join('\n'),
    );
    const helper = createWindowsHelper(script);
    helpers.push(helper);
    await helper.start();
    const started = Date.now();
    await expect(helper.ask('process', { pid: process.pid }, 300)).rejects.toThrow(/hung/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
