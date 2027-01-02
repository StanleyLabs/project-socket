import { describe, expect, it } from 'vitest';
import { loadUntilReady } from '../src/main.ts';

describe('startup model load', () => {
  it('retries when Ollama is not running and says when it is ready', async () => {
    const lines: string[] = [];
    let attempts = 0;
    await loadUntilReady({
      model: 'qwen3.5:4b',
      retryMs: 5,
      write: (line) => {
        lines.push(line);
      },
      load: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('Ollama is not running.');
      },
    });
    expect(attempts).toBe(3);
    expect(lines.some((line) => /not running/i.test(line))).toBe(true);
    expect(lines.at(-1)).toBe('Ready qwen3.5:4b');
  });

  it('names a missing model and keeps retrying', async () => {
    const lines: string[] = [];
    let attempts = 0;
    await loadUntilReady({
      model: 'qwen3.5:4b',
      retryMs: 5,
      write: (line) => {
        lines.push(line);
      },
      load: async () => {
        attempts += 1;
        if (attempts < 2) throw new Error('The model qwen3.5:4b is missing.');
      },
    });
    expect(attempts).toBe(2);
    expect(lines.some((line) => line.includes('qwen3.5:4b') && /missing/i.test(line))).toBe(true);
    expect(lines.at(-1)).toBe('Ready qwen3.5:4b');
  });
});
