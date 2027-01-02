import { spawnSync } from 'node:child_process';

const result = spawnSync('pnpm', ['exec', 'vitest', 'run'], {
  stdio: 'inherit',
  env: { ...process.env, FULL_TESTS: '1' },
  shell: true,
});
process.exit(result.status ?? 1);
