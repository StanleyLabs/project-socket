// Windows body settings. NOTE_DIR defaults to the user's Socket Test Notes folder.
import os from 'node:os';
import path from 'node:path';

export type DesktopConfig = {
  noteDir: string;
  stateDir: string;
  brainUrl: string;
};

export function readDesktopConfig(env: NodeJS.ProcessEnv = process.env): DesktopConfig {
  const configured = env['NOTE_DIR']?.trim();
  const home = env['USERPROFILE']?.trim() || os.homedir();
  const noteDir = configured && configured !== '' ? configured : path.join(home, 'Socket Test Notes');
  const stateDir = env['DESKTOP_STATE_DIR']?.trim() || path.join(home, 'Socket Desktop State');
  const brainUrl = env['BRAIN_URL']?.trim() || 'ws://127.0.0.1:8787';
  return { noteDir, stateDir, brainUrl };
}
