import path from 'node:path';
import { defineConfig } from 'vitest/config';

const root = path.resolve(__dirname, '../../..');

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: `${root}/shared/$1` },
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: `${root}/packages/billing/src/$1` },
      { find: /^@alga-psa\/jobs\/handlers\/(.*)$/, replacement: `${root}/packages/jobs/src/lib/handlers/$1` },
      { find: /^@alga-psa\/emulator-salesbuildr$/, replacement: `${root}/packages/emulators/salesbuildr/src/index.ts` },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
  },
});
