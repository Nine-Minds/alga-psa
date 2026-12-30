import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Conversions write and validate whole SQLite packages and pass 5s on a busy CI runner.
    testTimeout: 30_000,
  },
});
