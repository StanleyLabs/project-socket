import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createFakeReader } from '../src/fake-reader.ts';
import { createReader } from '../src/reader.ts';

const readerSrc = fileURLToPath(new URL('../src/reader.ts', import.meta.url));
const clientSrc = fileURLToPath(new URL('../src/client.ts', import.meta.url));

const FACTS = {
  pid: 11,
  window: '22',
  windowClass: 'Notepad',
  windowTitle: 'groceries.txt - Notepad',
  controlType: 'ControlType.Document',
  controlName: 'Text editor',
  controlClass: 'RichEditD2DPT',
  packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
  publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
  program: 'Notepad.exe',
  programPath:
    'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe',
  installLocation: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe',
  text: 'milk and eggs',
};

describe('fake reader', () => {
  it('returns the live window facts', async () => {
    const reader = createFakeReader({ facts: FACTS });
    await expect(reader.read(500)).resolves.toMatchObject({ window: '22', controlClass: 'RichEditD2DPT' });
    reader.stop();
  });

  it('refuses when the reader does not answer in 500 ms', async () => {
    const reader = createFakeReader({ facts: FACTS, delayMs: 800 });
    await expect(reader.read(500)).rejects.toThrow(/500|timeout|answer/i);
    reader.stop();
  });

  it('keeps a missing fact missing', async () => {
    const reader = createFakeReader({ facts: { ...FACTS, packageFamily: undefined } });
    const live = await reader.read(500);
    expect(live.packageFamily).toBeUndefined();
    reader.stop();
  });
});

describe('real reader wiring', () => {
  it('does not invent Notepad facts or read the first window', () => {
    const reader = readFileSync(readerSrc, 'utf8');
    const client = readFileSync(clientSrc, 'utf8');
    expect(reader).not.toMatch(/Notepad\.exe/);
    expect(reader).not.toMatch(/ClassName -eq 'Notepad'/);
    expect(reader).toMatch(/windowId/);
    expect(client).not.toMatch(/8wekyb3d8bbwe/);
    expect(client).not.toMatch(/notepad\.exe/);
    expect(client).not.toMatch(/pid: 0/);
  });

  it('refuses a read before a window is bound', async () => {
    const reader = createReader({
      start: async () => {},
      ask: () => Promise.resolve({}),
      stop() {},
    });
    await expect(reader.read(500)).rejects.toThrow(/window|Windows/i);
    reader.stop();
  });
});
