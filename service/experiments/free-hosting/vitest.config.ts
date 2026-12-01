import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['experiments/free-hosting/rehearsal.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
  },
});
