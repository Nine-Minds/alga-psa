import path from 'node:path';
import { defineConfig } from 'vitest/config';

const root = path.resolve(__dirname, '../../..');

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alga-psa\/emulator-avalara$/, replacement: `${root}/packages/emulators/avalara/src/index.ts` },
      { find: /^@alga-psa\/emulator-host$/, replacement: `${root}/packages/emulators/host/src/index.ts` },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
