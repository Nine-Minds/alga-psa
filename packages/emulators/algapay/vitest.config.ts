import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const currentDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@alga-psa\/shared\/lib\/algapay\/v1$/,
        replacement: resolve(currentDir, '../../../shared/lib/algapay/v1/index.ts'),
      },
      {
        find: /^@alga-psa\/shared\/lib\/algapay$/,
        replacement: resolve(currentDir, '../../../shared/lib/algapay/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
