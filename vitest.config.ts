import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 30_000,
    // CI disks are slow; run one file at a time there. Local machines stay parallel.
    fileParallelism: !process.env.CI,
  },
});
