import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.ts';

const dir = path.resolve('some-data');
const temps: string[] = [];

afterEach(() => {
  for (const folder of temps) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  temps.length = 0;
});

function personaFile(contents: string): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'persona-'));
  temps.push(folder);
  const file = path.join(folder, 'persona.yaml');
  writeFileSync(file, contents);
  return file;
}

describe('readConfig', () => {
  it('reads DATA_DIR and PORT', () => {
    expect(readConfig({ DATA_DIR: dir, PORT: '8123', HOME: 'ignored' })).toEqual({
      dataDir: dir,
      port: 8123,
      name: 'Socket',
      model: 'qwen3.5:4b',
      ollamaUrl: 'http://127.0.0.1:11434',
    });
  });

  it('loads MODEL and OLLAMA_URL defaults when they are unset', () => {
    const config = readConfig({ DATA_DIR: dir, PORT: '8123' });
    expect(config.model).toBe('qwen3.5:4b');
    expect(config.ollamaUrl).toBe('http://127.0.0.1:11434');
    expect(config.name).toBe('Socket');
  });

  it('reads the agent name from persona.yaml', () => {
    const file = personaFile('name: Helper\n');
    expect(readConfig({ DATA_DIR: dir, PORT: '8123' }, file).name).toBe('Helper');
  });

  it('refuses a missing persona.yaml', () => {
    const missing = path.join(tmpdir(), 'no-such-persona.yaml');
    expect(() => readConfig({ DATA_DIR: dir, PORT: '8123' }, missing)).toThrow(/persona\.yaml/);
  });

  it.each(['qwen3.5:cloud', 'gpt-oss:120b-cloud', 'cloud', 'something-cloud'])(
    'refuses the cloud model name %j',
    (model) => {
      expect(() => readConfig({ DATA_DIR: dir, PORT: '8123', MODEL: model })).toThrow(/MODEL/);
    },
  );

  it.each(['gpt-oss:20b', 'hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL', 'qwen3.5:4b'])(
    'allows the local model name %j',
    (model) => {
      expect(readConfig({ DATA_DIR: dir, PORT: '8123', MODEL: model }).model).toBe(model);
    },
  );

  it.each([
    'http://localhost:11434',
    'http://192.168.0.2:11434',
    'https://127.0.0.1:11434',
    'http://ollama.example:11434',
  ])('refuses the non-local Ollama address %j', (url) => {
    expect(() => readConfig({ DATA_DIR: dir, PORT: '8123', OLLAMA_URL: url })).toThrow(/OLLAMA_URL/);
  });

  it.each([undefined, '', '   '])('refuses a missing DATA_DIR (%j)', (value) => {
    expect(() => readConfig({ DATA_DIR: value, PORT: '8123' })).toThrow(/DATA_DIR/);
  });

  it.each(['data', './data', '../data', '~/data'])('refuses the relative DATA_DIR %j', (value) => {
    expect(() => readConfig({ DATA_DIR: value, PORT: '8123' })).toThrow(/DATA_DIR.*absolute/);
  });

  it.each(['\\\\server\\share', '\\\\server\\share\\data', '//server/share/data', '\\\\?\\UNC\\server\\share'])(
    'refuses the network DATA_DIR %j',
    (value) => {
      expect(() => readConfig({ DATA_DIR: value, PORT: '8123' })).toThrow(/DATA_DIR.*network/);
    },
  );

  it.each(['0', '1', '8123', '65535'])('accepts PORT %s', (value) => {
    expect(readConfig({ DATA_DIR: dir, PORT: value }).port).toBe(Number(value));
  });

  it.each([undefined, ''])('refuses a missing PORT (%j)', (value) => {
    expect(() => readConfig({ DATA_DIR: dir, PORT: value })).toThrow(/PORT/);
  });

  it.each(['-1', '65536', '99999999999999999999', '80.5', '1e3', '0x50', ' 80', '80 ', '+80', 'http', 'Infinity'])(
    'refuses PORT %j',
    (value) => {
      expect(() => readConfig({ DATA_DIR: dir, PORT: value })).toThrow(/PORT.*0.*65535/);
    },
  );
});
