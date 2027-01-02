// Crash record for work now running. Action IDs and driver identity only.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const CRASH_RECORD_NAME = 'running.json';

export type CrashRecord = {
  actionIds: string[];
  pid: number;
  program: string;
  startTime: number;
};

export type ProcessInfo = {
  program: string;
  startTime: number;
};

export type LeftoverTools = {
  readProcess(pid: number): ProcessInfo | undefined | Promise<ProcessInfo | undefined>;
  endProcess(pid: number): void;
};

function recordFile(stateDir: string): string {
  return path.join(stateDir, CRASH_RECORD_NAME);
}

function parseRecord(value: unknown): CrashRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record['actionIds']) || record['actionIds'].length === 0) return undefined;
  if (!record['actionIds'].every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128)) {
    return undefined;
  }
  if (typeof record['pid'] !== 'number' || !Number.isInteger(record['pid']) || record['pid'] <= 0) return undefined;
  if (typeof record['program'] !== 'string' || record['program'] === '') return undefined;
  if (typeof record['startTime'] !== 'number' || !Number.isInteger(record['startTime']) || record['startTime'] < 0) {
    return undefined;
  }
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'actionIds' && key !== 'pid' && key !== 'program' && key !== 'startTime')) {
    return undefined;
  }
  return {
    actionIds: record['actionIds'] as string[],
    pid: record['pid'],
    program: record['program'],
    startTime: record['startTime'],
  };
}

export function writeCrashRecord(stateDir: string, record: CrashRecord): void {
  const parsed = parseRecord(record);
  if (!parsed) throw new Error('The crash record is invalid.');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(recordFile(stateDir), `${JSON.stringify(parsed)}\n`);
}

export function readCrashRecord(stateDir: string): CrashRecord | undefined {
  const file = recordFile(stateDir);
  if (!existsSync(file)) return undefined;
  try {
    return parseRecord(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch {
    return undefined;
  }
}

export function clearCrashRecord(stateDir: string): void {
  rmSync(recordFile(stateDir), { force: true });
}

export async function clearLeftovers(stateDir: string, tools: LeftoverTools): Promise<void> {
  const record = readCrashRecord(stateDir);
  if (!record) {
    clearCrashRecord(stateDir);
    return;
  }
  const live = await tools.readProcess(record.pid);
  if (live && live.program === record.program && live.startTime === record.startTime) {
    tools.endProcess(record.pid);
  }
  clearCrashRecord(stateDir);
}
