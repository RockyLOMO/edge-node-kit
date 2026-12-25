import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['../tools/testing/require-queue.mjs'],
    maxWorkers: 2,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
