import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    globalSetup: ['./tests/global-setup.ts'],
    setupFiles: ['./tests/setup-env.ts'],
    // Tests share one database, so run files one after another.
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 120000,
  },
});
