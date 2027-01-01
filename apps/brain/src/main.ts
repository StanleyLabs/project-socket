// Starts the brain from DATA_DIR and PORT. Prints facts only: never action arguments.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startBrain, type Brain } from './brain.ts';
import { readConfig } from './config.ts';

const PRINT_LIMIT = 100;
const CRASH_WAIT_MS = 100;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

export function printable(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, '?');
  return cleaned.length <= PRINT_LIMIT ? cleaned : cleaned.slice(0, PRINT_LIMIT);
}

function firstSentence(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split(/\r?\n/, 1)[0]?.trim() || 'The brain could not start.';
  if (/EADDRINUSE|address already in use/i.test(text)) {
    return 'That port is already in use. Choose a free PORT and start the brain again.';
  }
  return line;
}

function writeLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<void> {
  let brain: Brain | undefined;
  let closing = false;
  let crashing = false;

  const crash = () => {
    if (crashing) return;
    crashing = true;
    try {
      brain?.stop();
    } catch {
      // A second failure during stop must not prevent the exit.
    }
    setTimeout(() => {
      process.exit(1);
    }, CRASH_WAIT_MS);
  };

  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);

  try {
    const config = readConfig();
    brain = await startBrain({
      dataDir: config.dataDir,
      port: config.port,
      onWarning(message) {
        writeLine(message.replace(/[\u0000-\u001F\u007F-\u009F]/g, '?'));
      },
    });
  } catch (error) {
    process.stderr.write(`${firstSentence(error)}\n`);
    process.exit(1);
  }

  writeLine(`Listening on 127.0.0.1:${brain.port}`);
  writeLine(`Brain number ${brain.brainNumber}`);
  writeLine(`Data folder ${readConfig().dataDir}`);

  brain.subscribe('bodyConnected', (event) => {
    writeLine(`connected ${printable(event.bodyId)}`);
  });
  brain.subscribe('bodyDisconnected', (event) => {
    writeLine(`disconnected ${printable(event.bodyId)}`);
  });
  brain.subscribe('stopRequested', (event) => {
    const who = event.requestedBy ? ` ${printable(event.requestedBy)}` : '';
    writeLine(`stop ${printable(event.source)}${who}`);
  });
  brain.subscribe('actionFinished', (event) => {
    writeLine(`finished ${printable(event.actionId)} ${printable(event.outcome)}`);
  });

  const closeCleanly = () => {
    if (crashing) return;
    if (closing) {
      process.exit(0);
    }
    closing = true;
    const running = brain;
    if (!running) {
      process.exit(1);
    }
    void running
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch(() => {
        process.exit(1);
      });
  };

  for (const signal of STOP_SIGNALS) {
    try {
      process.on(signal, closeCleanly);
    } catch {
      // Some signals are missing on some systems.
    }
  }
}

const startedAsProgram =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (startedAsProgram) {
  void main();
}
