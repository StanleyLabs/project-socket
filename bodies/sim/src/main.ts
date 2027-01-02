// Starts the sim body from BRAIN_URL, BODY_ID and SIM_STATE_DIR.
// Prints connects, disconnects, actions and stops. Never prints arguments.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertLocalBrainUrl, startSimClient, type SimClient } from './client.ts';

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

function readEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`${name} is not set.`);
  }
  return value;
}

function writeLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<void> {
  const state: { client?: SimClient } = {};
  let stopRequested = false;
  let announced = false;

  const closeCleanly = () => {
    if (stopRequested) {
      process.exit(0);
    }
    stopRequested = true;
    if (!state.client || !announced) return;
    void state.client.close().then(() => process.exit(0)).catch(() => process.exit(1));
  };

  for (const signal of STOP_SIGNALS) {
    try {
      process.on(signal, closeCleanly);
    } catch {
      // Some signals are missing on some systems.
    }
  }

  let url: string;
  let bodyId: string;
  let stateDir: string;
  try {
    url = readEnv('BRAIN_URL');
    bodyId = readEnv('BODY_ID');
    stateDir = readEnv('SIM_STATE_DIR');
    assertLocalBrainUrl(url);
    if (!path.isAbsolute(stateDir)) {
      throw new Error('SIM_STATE_DIR must be an absolute path.');
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }

  state.client = startSimClient({
    url,
    bodyId,
    stateDir,
    print: writeLine,
  });

  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  if (stopRequested) {
    void state.client.close().then(() => process.exit(0)).catch(() => process.exit(1));
    return;
  }

  announced = true;
  if (stopRequested) {
    void state.client.close().then(() => process.exit(0)).catch(() => process.exit(1));
    return;
  }
  writeLine('Ready');
}

const startedAsProgram =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (startedAsProgram) {
  void main();
}
