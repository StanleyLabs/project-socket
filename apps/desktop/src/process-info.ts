// Looks up a live process by pid. Used to match crash leftovers.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { LeftoverTools, ProcessInfo } from './crash-record.ts';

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

function windowsProcess(pid: number): ProcessInfo | undefined {
  try {
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; $start = [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds(); Write-Output ($p.ProcessName + '.exe'); Write-Output $start; if ($p.Path) { Write-Output $p.Path }`,
      ],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true },
    );
    const lines = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const startTime = Number(lines[1]);
    const fromPath = lines[2] ? path.basename(lines[2]) : '';
    const program = fromPath || lines[0] || '';
    if (program === '' || !Number.isInteger(startTime)) return undefined;
    return { program, startTime };
  } catch {
    return undefined;
  }
}

export function readProcess(pid: number): ProcessInfo | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return process.platform === 'win32' ? windowsProcess(pid) : linuxProcess(pid);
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
