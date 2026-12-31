import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

const root = path.resolve(__dirname, '../../..');

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@alga-psa\/emulator-avalara$/, replacement: `${root}/packages/emulators/avalara/src/index.ts` },
      { find: /^@alga-psa\/emulator-host$/, replacement: `${root}/packages/emulators/host/src/index.ts` },
      // From source, so the tests do not depend on a built dist.
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: `${root}/packages/billing/src/$1` },
      { find: /^@alga-psa\/core\/secrets$/, replacement: `${root}/packages/core/src/lib/secrets/index.ts` },
      { find: /^@alga-psa\/core\/(formatters|version)$/, replacement: `${root}/packages/core/src/lib/$1.ts` },
      { find: /^@enterprise\/(.*)$/, replacement: `${root}/ee/server/src/$1` },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Real Postgres; run from server/ with vitest.workspace-db.config.ts.
    exclude: [...configDefaults.exclude, '**/*.db.test.ts'],
  },
});
