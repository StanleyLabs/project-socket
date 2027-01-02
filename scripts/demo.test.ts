import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

describe('pnpm demo', () => {
  it('runs once, prints the five outcomes, and leaves the real data folder alone', async () => {
    const realDir = mkdtempSync(path.join(tmpdir(), 'real-data-'));
    const marker = path.join(realDir, 'keep.txt');
    writeFileSync(marker, 'untouched\n');
    const before = readdirSync(realDir).sort();

    const started = Date.now();
    const child = spawn('pnpm demo', {
      cwd: repoRoot,
      env: { ...process.env, DATA_DIR: realDir, PORT: '1' },
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const result = await new Promise<{ code: number | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('pnpm demo did not finish in 10 seconds'));
      }, 10_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve({ code });
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const elapsed = Date.now() - started;

    try {
      expect(result.code).toBe(0);
      expect(elapsed).toBeLessThan(10_000);
      expect(stdout).toMatch(/success/i);
      expect(stdout).toMatch(/refus/i);
      expect(stdout).toMatch(/expir/i);
      expect(stdout).toMatch(/stop/i);
      expect(stdout).toMatch(/overdue/i);
      expect(readFileSync(marker, 'utf8')).toBe('untouched\n');
      expect(readdirSync(realDir).sort()).toEqual(before);
      expect(`${stdout}${stderr}`).not.toContain(realDir);
    } finally {
      rmSync(realDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
