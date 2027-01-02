// Starts the brain from DATA_DIR, PORT, persona.yaml, MODEL and OLLAMA_URL.
// Prints facts only: never action arguments.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startBrain, type Brain } from './brain.ts';
import { readConfig } from './config.ts';
import { createOllamaModel } from './models/ollama.ts';

export const MODEL_RETRY_MS = 3_000;

export async function loadUntilReady(options: {
  model: string;
  load: () => Promise<void>;
  write: (line: string) => void;
  retryMs?: number;
  stopped?: () => boolean;
}): Promise<void> {
  const retryMs = options.retryMs ?? MODEL_RETRY_MS;
  for (;;) {
    if (options.stopped?.()) return;
    try {
      await options.load();
      if (options.stopped?.()) return;
      options.write(`Ready ${options.model}`);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.write(message.split(/\r?\n/, 1)[0] || 'The model could not be loaded.');
      await new Promise<void>((resolve) => {
        setTimeout(resolve, retryMs);
      });
    }
  }
}

const PRINT_LIMIT = 100;
const CRASH_WAIT_MS = 100;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

export const ERROR_REPEAT_MS = 60_000;
export const ERROR_MESSAGE_LIMIT = 100;

export function printable(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, '?');
  return cleaned.length <= PRINT_LIMIT ? cleaned : cleaned.slice(0, PRINT_LIMIT);
}

export function cleanedErrorLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split(/\r?\n/, 1)[0] ?? '';
  return printable(line) || 'The brain hit a problem.';
}

export function createErrorPrinter(options?: {
  now?: () => number;
  write?: (line: string) => void;
}): (error: unknown) => void {
  const now = options?.now ?? Date.now;
  const write = options?.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const remembered = new Map<string, { printedAt: number; count: number }>();

  return (error: unknown) => {
    const message = cleanedErrorLine(error);
    const at = now();
    const existing = remembered.get(message);
    if (!existing) {
      if (remembered.size >= ERROR_MESSAGE_LIMIT) {
        const oldest = remembered.keys().next().value;
        if (oldest !== undefined) remembered.delete(oldest);
      }
      remembered.set(message, { printedAt: at, count: 1 });
      write(message);
      return;
    }
    if (at - existing.printedAt >= ERROR_REPEAT_MS) {
      write(existing.count > 1 ? `${message} (${existing.count})` : message);
      existing.printedAt = at;
      existing.count = 1;
      return;
    }
    existing.count += 1;
  };
}

export function formatCrash(error: unknown): string {
  if (error instanceof Error) {
    const stack = error.stack ?? `${error.name}: ${error.message}`;
    return stack.replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '?');
  }
  return cleanedErrorLine(error);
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
  let crashing = false;
  let running = false;
  let stopRequested = false;
  let announced = false;
  const printError = createErrorPrinter();

  const crash = (error: unknown) => {
    if (crashing) return;
    crashing = true;
    try {
      process.stderr.write(`${formatCrash(error)}\n`);
    } catch {
      // A failed crash print must not prevent the exit.
    }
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

  const finishClose = (started: Brain) => {
    void started
      .close()
      .then((report) => {
        if (report.unsaved > 0) {
          process.stderr.write(`${report.unsaved} unsaved log entries\n`);
        }
        process.exit(0);
      })
      .catch(() => {
        process.exit(1);
      });
  };

  const closeCleanly = () => {
    if (crashing) return;
    if (stopRequested) {
      process.exit(0);
    }
    stopRequested = true;
    if (!brain || !announced) return;
    finishClose(brain);
  };

  for (const signal of STOP_SIGNALS) {
    try {
      process.on(signal, closeCleanly);
    } catch {
      // Some signals are missing on some systems.
    }
  }

  let dataDir: string;
  try {
    const config = readConfig();
    dataDir = config.dataDir;
    brain = await startBrain({
      dataDir: config.dataDir,
      port: config.port,
      onWarning(message) {
        writeLine(message.replace(/[\u0000-\u001F\u007F-\u009F]/g, '?'));
      },
      onError(error) {
        if (running) printError(error);
      },
    });
    running = true;
  } catch (error) {
    process.stderr.write(`${firstSentence(error)}\n`);
    process.exit(1);
  }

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

  // Let a signal that arrived during startup run before the ready line.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  if (stopRequested) {
    finishClose(brain);
    return;
  }

  announced = true;
  if (stopRequested) {
    finishClose(brain);
    return;
  }
  writeLine(`Listening on 127.0.0.1:${brain.port}`);
  writeLine(`Brain number ${brain.brainNumber}`);
  writeLine(`Data folder ${dataDir}`);

  try {
    const config = readConfig();
    const model = createOllamaModel({ url: config.ollamaUrl, model: config.model });
    await loadUntilReady({
      model: config.model,
      load: () => model.load(),
      write: writeLine,
      stopped: () => stopRequested,
    });
  } catch (error) {
    writeLine(firstSentence(error));
  }
}

const startedAsProgram =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (startedAsProgram) {
  void main();
}
