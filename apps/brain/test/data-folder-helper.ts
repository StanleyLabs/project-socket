// A stand-in brain for data-folder.test.ts. It opens a data folder in its own
// process when told to, and reports what happened to its parent.
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { z } from 'zod';
import { DataFolderError, openDataFolder, type DataFolder } from '../src/data-folder.ts';

const commandSchema = z.discriminatedUnion('cmd', [
  z.strictObject({ cmd: z.literal('open'), dir: z.string(), forget: z.boolean() }),
  z.strictObject({ cmd: z.literal('collectGarbage') }),
  z.strictObject({ cmd: z.literal('close') }),
]);

let held: DataFolder | undefined;

function send(message: object): void {
  process.send?.(message);
}

function open(dir: string, forget: boolean): object {
  const start = performance.now();
  try {
    const folder = openDataFolder(dir);
    const elapsedMs = performance.now() - start;
    // Dropping the handle leaves only the module's own reference to the lock.
    if (!forget) held = folder;
    return { kind: 'opened', brainNumber: folder.brainNumber, elapsedMs };
  } catch (error) {
    const elapsedMs = performance.now() - start;
    if (!(error instanceof DataFolderError)) throw error;
    return { kind: 'refused', code: error.code, message: error.message, elapsedMs };
  }
}

async function collectGarbage(): Promise<object> {
  const gc = globalThis.gc;
  if (!gc) throw new Error('Start the helper with --expose-gc');
  const witness = (() => new WeakRef({}))();
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  await new Promise((resolve) => setImmediate(resolve));
  return { kind: 'collected', collected: witness.deref() === undefined };
}

process.on('disconnect', () => process.exit(0));

process.on('message', (raw) => {
  const command = commandSchema.parse(raw);
  switch (command.cmd) {
    case 'open':
      send(open(command.dir, command.forget));
      break;
    case 'collectGarbage':
      void collectGarbage().then(send);
      break;
    case 'close':
      if (!held) throw new Error('No data folder is open');
      held.close();
      held = undefined;
      send({ kind: 'closed' });
      break;
  }
});

send({ kind: 'ready' });
