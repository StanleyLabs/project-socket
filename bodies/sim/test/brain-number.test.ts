import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BRAIN_NUMBER_FILE, openBrainNumberStore } from '../src/brain-number.ts';

let temps: string[] = [];

afterEach(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sim-brain-'));
  temps.push(dir);
  return dir;
}

describe('brain number', () => {
  it('accepts the first number, then an equal or higher one, and refuses a lower one', () => {
    const dir = tempDir();
    const store = openBrainNumberStore(dir);
    expect(store.accept(3)).toEqual({ ok: true, brainNumber: 3 });
    expect(store.accept(3)).toEqual({ ok: true, brainNumber: 3 });
    expect(store.accept(4)).toEqual({ ok: true, brainNumber: 4 });
    const refused = store.accept(2);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('a lower brain number was accepted');
    expect(refused.reason).toBe('lower');
    expect(refused.error).toMatch(/lower|older|brain number/i);
    expect(store.highest()).toBe(4);
  });

  it('saves the number before accepting it, and the number survives a restart', () => {
    const dir = tempDir();
    const first = openBrainNumberStore(dir);
    expect(first.highest()).toBeNull();
    expect(first.accept(5)).toEqual({ ok: true, brainNumber: 5 });
    expect(readFileSync(path.join(dir, BRAIN_NUMBER_FILE), 'utf8')).toMatch(/5/);

    const second = openBrainNumberStore(dir);
    expect(second.highest()).toBe(5);
    expect(second.accept(4).ok).toBe(false);
    expect(second.accept(5)).toEqual({ ok: true, brainNumber: 5 });
  });

  it('accepts an equal number without saving the file again', async () => {
    const dir = tempDir();
    const store = openBrainNumberStore(dir);
    expect(store.accept(7)).toEqual({ ok: true, brainNumber: 7 });
    const file = path.join(dir, BRAIN_NUMBER_FILE);
    const before = statSync(file);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.accept(7)).toEqual({ ok: true, brainNumber: 7 });
    const after = statSync(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);
    expect(readFileSync(file, 'utf8')).toMatch(/7/);
  });

  it('refuses every brain with a clear error when the file is damaged, and never resets by itself', () => {
    const dir = tempDir();
    const file = path.join(dir, BRAIN_NUMBER_FILE);
    writeFileSync(file, 'not-a-number');
    const store = openBrainNumberStore(dir);
    const refused = store.accept(1);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('damaged store accepted a brain');
    expect(refused.reason).toBe('damaged');
    expect(refused.error).toMatch(/damaged|unusable|brain number/i);
    expect(readFileSync(file, 'utf8')).toBe('not-a-number');
    expect(store.accept(99).ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('not-a-number');
  });
});
