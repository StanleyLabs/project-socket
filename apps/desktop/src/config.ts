// Windows body settings. NOTE_DIR defaults to the user's Socket Test Notes folder.
import os from 'node:os';
import path from 'node:path';

export type DesktopConfig = {
  noteDir: string;
};

export function readDesktopConfig(env: NodeJS.ProcessEnv = process.env): DesktopConfig {
  const configured = env['NOTE_DIR']?.trim();
  if (configured) return { noteDir: configured };
  const home = env['USERPROFILE']?.trim() || os.homedir();
  return { noteDir: path.join(home, 'Socket Test Notes') };
}
