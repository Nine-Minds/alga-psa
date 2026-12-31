import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The test drives the EE client from source, without a core build.
    alias: { '@alga-psa/core/net/safeFetch': path.resolve(__dirname, '../../core/src/lib/net/safeFetch.ts') },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
