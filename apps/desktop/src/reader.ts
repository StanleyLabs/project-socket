// Window reader bound to one window ID. Uses the long-running Windows helper.
import type { LiveFacts, Reader } from './fake-reader.ts';
import { getWindowsHelper, type WindowsHelper } from './windows-helper.ts';

export type { LiveFacts, Reader };

const FACT_KEYS = [
  'window',
  'windowClass',
  'windowTitle',
  'controlType',
  'controlName',
  'controlClass',
  'packageFamily',
  'publisher',
  'program',
  'programPath',
  'installLocation',
  'text',
] as const;

function factsFrom(parsed: Record<string, unknown>): LiveFacts {
  const facts: LiveFacts = {};
  if (typeof parsed['pid'] === 'number' && Number.isInteger(parsed['pid'])) facts.pid = parsed['pid'];
  if (parsed['tab'] === true) facts.tab = true;
  for (const key of FACT_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value !== '') facts[key] = value;
  }
  return facts;
}

export function createReader(helper: WindowsHelper = getWindowsHelper()): Reader {
  let windowId: number | undefined;

  return {
    bind(id) {
      windowId = id;
    },
    async read(timeoutMs) {
      if (process.platform !== 'win32') throw new Error('The Windows helper runs only on Windows.');
      if (windowId === undefined) throw new Error('The reader has no window.');
      const parsed = await helper.ask('read', { windowId }, timeoutMs);
      if (parsed['ok'] === false) throw new Error('The reader could not see the Notepad window.');
      return factsFrom(parsed);
    },
    stop() {
      windowId = undefined;
    },
  };
}
