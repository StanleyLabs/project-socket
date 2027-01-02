// Makes a note path inside NOTE_DIR. The brain never sends a path.
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function notePath(noteDir: string, name: string): string {
  if (name.trim() === '') throw new Error('The note name is unsafe.');
  if (/[\\/]/.test(name) || name.includes('..') || path.isAbsolute(name) || /^[a-zA-Z]:/.test(name)) {
    throw new Error('The note name must not leave the notes folder.');
  }
  if (name.endsWith('.') || name.endsWith(' ')) throw new Error('The note name is unsafe: trailing dot or space.');
  if (RESERVED.test(name)) throw new Error('The note name is a reserved Windows name.');
  if (/[<>:"|?*\u0000-\u001F]/.test(name)) throw new Error('The note name is unsafe.');

  const folder = path.resolve(noteDir);
  const file = path.resolve(folder, `${name}.txt`);
  const relative = path.relative(folder, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('The note name must not leave the notes folder.');
  }
  return file;
}

export function createNoteFile(noteDir: string, name: string): string {
  const file = notePath(noteDir, name);
  mkdirSync(noteDir, { recursive: true });
  if (existsSync(file)) throw new Error('The note file already exists.');
  const fd = openSync(file, 'wx');
  try {
    writeSync(fd, '');
  } finally {
    closeSync(fd);
  }
  return file;
}
