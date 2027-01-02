// Stores the highest brain number this body has accepted. The number is saved
// before it is accepted. A damaged file refuses every brain and is never reset.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const BRAIN_NUMBER_FILE = 'brain-number';
const TEMP_FILE = 'brain-number-new';

export type BrainNumberAccept =
  | { ok: true; brainNumber: number }
  | { ok: false; reason: 'lower' | 'damaged' | 'invalid'; error: string };

export type BrainNumberStore = {
  highest(): number | null;
  accept(brainNumber: number): BrainNumberAccept;
};

function filePath(stateDir: string): string {
  return path.join(stateDir, BRAIN_NUMBER_FILE);
}

function tempPath(stateDir: string): string {
  return path.join(stateDir, TEMP_FILE);
}

function syncFile(file: string): void {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function damaged(stateDir: string, why: string): Extract<BrainNumberAccept, { ok: false }> {
  return {
    ok: false,
    reason: 'damaged',
    error: `The brain number file in "${stateDir}" is damaged or unusable: ${why}. It was left unchanged.`,
  };
}

function parseNumber(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1) return undefined;
  return value;
}

function readStored(stateDir: string): { kind: 'missing' } | { kind: 'ok'; value: number } | { kind: 'damaged'; why: string } {
  const file = filePath(stateDir);
  if (!existsSync(file)) return { kind: 'missing' };
  try {
    const parsed = parseNumber(readFileSync(file, 'utf8'));
    if (parsed === undefined) return { kind: 'damaged', why: 'it is not one whole number of 1 or more' };
    return { kind: 'ok', value: parsed };
  } catch (error) {
    return { kind: 'damaged', why: error instanceof Error ? error.message : String(error) };
  }
}

function syncFolder(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function saveNumber(stateDir: string, brainNumber: number): void {
  mkdirSync(stateDir, { recursive: true });
  const temporary = tempPath(stateDir);
  writeFileSync(temporary, `${brainNumber}\n`);
  syncFile(temporary);
  renameSync(temporary, filePath(stateDir));
  syncFolder(stateDir);
}

export function openBrainNumberStore(stateDir: string): BrainNumberStore {
  return {
    highest() {
      const stored = readStored(stateDir);
      if (stored.kind === 'missing') return null;
      if (stored.kind === 'damaged') {
        throw new Error(damaged(stateDir, stored.why).error);
      }
      return stored.value;
    },
    accept(brainNumber) {
      if (!Number.isInteger(brainNumber) || brainNumber < 1) {
        return {
          ok: false,
          reason: 'invalid',
          error: 'A brain number must be one whole number of 1 or more.',
        };
      }
      const stored = readStored(stateDir);
      if (stored.kind === 'damaged') return damaged(stateDir, stored.why);
      if (stored.kind === 'ok' && brainNumber < stored.value) {
        return {
          ok: false,
          reason: 'lower',
          error: `This brain number ${brainNumber} is lower than the last accepted number ${stored.value}.`,
        };
      }
      if (stored.kind === 'ok' && brainNumber === stored.value) {
        return { ok: true, brainNumber };
      }
      try {
        saveNumber(stateDir, brainNumber);
      } catch (error) {
        try {
          rmSync(tempPath(stateDir), { force: true });
        } catch {
          // The failed save is already being reported.
        }
        return {
          ok: false,
          reason: 'damaged',
          error: `The brain number could not be saved: ${error instanceof Error ? error.message : String(error)}.`,
        };
      }
      return { ok: true, brainNumber };
    },
  };
}
