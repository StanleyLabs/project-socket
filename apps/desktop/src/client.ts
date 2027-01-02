// Starts the shared body client with the desktop kind, capabilities and executor.
import { spawn } from 'node:child_process';
import { startBodyClient, type BodyClient, type BodyClientOptions } from 'body-kit';
import { DESKTOP_CAPABILITIES } from './capabilities.ts';
import { createCuaDriver } from './driver.ts';
import { createExecutor, type AppFacts, type OpenedNote } from './executor.ts';
import type { Driver } from './fake-driver.ts';
import { createReader } from './reader.ts';
import type { Reader } from './fake-reader.ts';
import type { LeftoverTools } from './crash-record.ts';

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

function defaultLookupApp(): Promise<AppFacts> {
  return Promise.resolve({
    program: 'Notepad.exe',
    packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
    publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
  });
}

function defaultOpenNote(file: string): Promise<OpenedNote> {
  spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' }).unref();
  return Promise.resolve({ pid: 0, windowId: 0 });
}

export function startDesktopClient(options: DesktopClientOptions): DesktopClient {
  const holder: { client?: DesktopClient } = {};
  const reader = options.reader ?? createReader();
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
        lookupApp: options.lookupApp ?? defaultLookupApp,
        openNote: options.openNote ?? defaultOpenNote,
        leftoverTools: options.leftoverTools ?? {
          readProcess() {
            return undefined;
          },
          endProcess() {},
        },
        onObserve(sensor, data) {
          holder.client?.observe(sensor, data);
        },
      });
    },
  });
  return holder.client;
}
