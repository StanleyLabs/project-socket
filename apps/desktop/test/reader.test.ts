import { describe, expect, it } from 'vitest';
import { createFakeReader } from '../src/fake-reader.ts';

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
  programPath: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_8wekyb3d8bbwe\\Notepad\\Notepad.exe',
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
});
