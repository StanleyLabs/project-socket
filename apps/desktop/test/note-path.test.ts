import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDesktopConfig } from '../src/config.ts';
import { createNoteFile, notePath } from '../src/note-path.ts';

let temps: string[] = [];

afterEach(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'note-path-'));
  temps.push(dir);
  return dir;
}

describe('note path', () => {
  it('defaults NOTE_DIR under the user profile', () => {
    const config = readDesktopConfig({});
    expect(config.noteDir.endsWith(`${path.sep}Socket Test Notes`) || config.noteDir.endsWith('/Socket Test Notes')).toBe(
      true,
    );
  });

  it('makes a path from the note name inside NOTE_DIR', () => {
    const dir = tempDir();
    expect(notePath(dir, 'groceries')).toBe(path.join(dir, 'groceries.txt'));
  });

  it('refuses a name that leaves the folder', () => {
    const dir = tempDir();
    expect(() => notePath(dir, '..\\outside')).toThrow(/leave|escape|folder/i);
    expect(() => notePath(dir, '../outside')).toThrow(/leave|escape|folder/i);
    expect(() => notePath(dir, 'C:\\Windows\\notepad')).toThrow(/leave|escape|folder|unsafe/i);
  });

  it('refuses CON, NUL, a trailing dot and a trailing space', () => {
    const dir = tempDir();
    expect(() => notePath(dir, 'CON')).toThrow(/unsafe|reserved/i);
    expect(() => notePath(dir, 'NUL')).toThrow(/unsafe|reserved/i);
    expect(() => notePath(dir, 'groceries.')).toThrow(/unsafe|trailing/i);
    expect(() => notePath(dir, 'groceries ')).toThrow(/unsafe|trailing/i);
  });

  it('refuses an existing file and leaves it unchanged', () => {
    const dir = tempDir();
    const file = path.join(dir, 'groceries.txt');
    writeFileSync(file, 'keep me');
    expect(() => createNoteFile(dir, 'groceries')).toThrow(/exist/i);
    expect(readFileSync(file, 'utf8')).toBe('keep me');
  });
});
