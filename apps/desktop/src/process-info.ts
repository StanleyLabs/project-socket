// Looks up a live process by pid. Used to match crash leftovers.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { LeftoverTools, ProcessInfo } from './crash-record.ts';
import { getWindowsHelper } from './windows-helper.ts';

function linuxProcess(pid: number): ProcessInfo | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return undefined;
    const fields = stat.slice(close + 2).split(' ');
    const startTicks = Number(fields[19]);
    if (!Number.isFinite(startTicks)) return undefined;
    const program = path.basename(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] || '');
    if (program === '') return undefined;
    return { program, startTime: Math.trunc(startTicks) };
  } catch {
    return undefined;
  }
}

function darwinProcess(pid: number): ProcessInfo | undefined {
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    if (output === '') return undefined;
    const match = output.match(/^(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/);
    if (!match) return undefined;
    const startTime = Date.parse(match[1] ?? '');
    const program = path.basename((match[2] ?? '').trim());
    if (!Number.isFinite(startTime) || program === '') return undefined;
    return { program, startTime };
  } catch {
    return undefined;
  }
}

async function windowsProcess(pid: number): Promise<ProcessInfo | undefined> {
  try {
    const reply = await getWindowsHelper().ask('process', { pid }, 2_000);
    if (reply['ok'] === false) return undefined;
    const program = typeof reply['program'] === 'string' ? reply['program'] : '';
    const startTime = typeof reply['startTime'] === 'number' ? reply['startTime'] : Number.NaN;
    if (program === '' || !Number.isInteger(startTime)) return undefined;
    return { program, startTime };
  } catch {
    return undefined;
  }
}

export async function readProcess(pid: number): Promise<ProcessInfo | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'win32') return windowsProcess(pid);
  if (process.platform === 'darwin') return darwinProcess(pid);
  return linuxProcess(pid);
}

export function endProcess(pid: number): void {
  try {
    process.kill(pid);
  } catch {
    // The process may already be gone.
  }
}

export function liveProcessTools(): LeftoverTools {
  return { readProcess, endProcess };
}
