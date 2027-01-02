// Starts the shared body client with the desktop kind, capabilities and executor.
import { startBodyClient, type BodyClient, type BodyClientOptions } from 'body-kit';
import { DESKTOP_CAPABILITIES } from './capabilities.ts';
import { createCuaDriver } from './driver.ts';
import { createExecutor, type AppFacts, type OpenedNote } from './executor.ts';
import type { Driver } from './fake-driver.ts';
import { createReader } from './reader.ts';
import type { Reader } from './fake-reader.ts';
import type { LeftoverTools } from './crash-record.ts';
import { liveProcessTools } from './process-info.ts';
import { getWindowsHelper, stopSharedWindowsHelper } from './windows-helper.ts';

export { assertLocalBrainUrl, type ClientSwitches } from 'body-kit';

export type DesktopClientOptions = Omit<BodyClientOptions, 'kind' | 'capabilities' | 'createExecutor' | 'bodyId'> & {
  bodyId?: string;
  noteDir: string;
  reader?: Reader;
  createDriver?: () => Driver;
  lookupApp?: () => Promise<AppFacts>;
  openNote?: (file: string) => Promise<OpenedNote>;
  leftoverTools?: LeftoverTools;
};

export type DesktopClient = BodyClient;

function textField(reply: Record<string, unknown>, key: string): string | undefined {
  const value = reply[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

async function liveLookupApp(): Promise<AppFacts> {
  if (process.platform !== 'win32') throw new Error('Notepad lookup runs only on Windows.');
  const reply = await getWindowsHelper().ask('lookup', {}, 5_000);
  const facts: AppFacts = {};
  const program = textField(reply, 'program');
  const packageFamily = textField(reply, 'packageFamily');
  const publisher = textField(reply, 'publisher');
  const exe = textField(reply, 'path');
  if (program) facts.program = program;
  if (packageFamily) facts.packageFamily = packageFamily;
  if (publisher) facts.publisher = publisher;
  if (exe) facts.path = exe;
  return facts;
}

async function liveOpenNote(file: string, lookup: () => Promise<AppFacts>): Promise<OpenedNote> {
  if (process.platform !== 'win32') throw new Error('Opening Notepad runs only on Windows.');
  const app = await lookup();
  if (!app.path) throw new Error('The installed Notepad path is missing.');
  const reply = await getWindowsHelper().ask('open', { path: app.path, file }, 16_000);
  if (reply['tab'] === true) return { tab: true };
  const pid = typeof reply['pid'] === 'number' ? reply['pid'] : Number.NaN;
  const windowId = typeof reply['windowId'] === 'number' ? reply['windowId'] : Number.NaN;
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(windowId) || windowId === 0) {
    throw new Error('The opened Notepad window could not be identified.');
  }
  return { pid, windowId };
}

export function startDesktopClient(options: DesktopClientOptions): DesktopClient {
  const holder: { client?: DesktopClient } = {};
  const reader = options.reader ?? createReader();
  const lookupApp = options.lookupApp ?? liveLookupApp;
  const openNote = options.openNote ?? ((file: string) => liveOpenNote(file, lookupApp));
  const leftoverTools = options.leftoverTools ?? liveProcessTools();
  const usesHelper =
    process.platform === 'win32' &&
    (options.reader === undefined ||
      options.lookupApp === undefined ||
      options.openNote === undefined ||
      options.leftoverTools === undefined);
  if (usesHelper) void getWindowsHelper().start().catch(() => {});
  holder.client = startBodyClient({
    url: options.url,
    bodyId: options.bodyId ?? 'desktop',
    stateDir: options.stateDir,
    kind: 'desktop',
    capabilities: DESKTOP_CAPABILITIES,
    ...(options.print !== undefined ? { print: options.print } : {}),
    ...(options.timers !== undefined ? { timers: options.timers } : {}),
    ...(options.monoMs !== undefined ? { monoMs: options.monoMs } : {}),
    ...(options.random !== undefined ? { random: options.random } : {}),
    ...(options.switches !== undefined ? { switches: options.switches } : {}),
    createExecutor(executorOptions) {
      return createExecutor({
        ...executorOptions,
        noteDir: options.noteDir,
        reader,
        createDriver: options.createDriver ?? (() => createCuaDriver()),
        lookupApp,
        openNote,
        leftoverTools,
        onObserve(sensor, data) {
          holder.client?.observe(sensor, data);
        },
      });
    },
  });
  const inner = holder.client;
  return {
    ...inner,
    async close() {
      await inner.close();
      reader.stop();
      if (usesHelper) stopSharedWindowsHelper();
    },
  };
}
