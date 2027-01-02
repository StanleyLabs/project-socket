import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 30_000,
    // Many tests measure real time and start other processes, so run one file at a time here and on GitHub.
    fileParallelism: false,
  },
});
