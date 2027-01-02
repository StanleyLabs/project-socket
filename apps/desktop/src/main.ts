// Starts the Windows body from BRAIN_URL, NOTE_DIR and DESKTOP_STATE_DIR.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertLocalBrainUrl, startDesktopClient, type DesktopClient } from './client.ts';
import { readDesktopConfig } from './config.ts';

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

function writeLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<void> {
  const state: { client?: DesktopClient } = {};
  let stopRequested = false;
  const closeCleanly = () => {
    if (stopRequested) process.exit(0);
    stopRequested = true;
    if (!state.client) return;
    void state.client.close().then(() => process.exit(0)).catch(() => process.exit(1));
  };
  for (const signal of STOP_SIGNALS) {
    try {
      process.on(signal, closeCleanly);
    } catch {
      // Some signals are missing on some systems.
    }
  }

  const config = readDesktopConfig();
  assertLocalBrainUrl(config.brainUrl);
  if (!path.isAbsolute(config.stateDir)) {
    throw new Error('DESKTOP_STATE_DIR must be an absolute path.');
  }
  state.client = startDesktopClient({
    url: config.brainUrl,
    stateDir: config.stateDir,
    noteDir: config.noteDir,
    print: writeLine,
  });
  writeLine('Ready');
}

const startedAsProgram =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (startedAsProgram) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
