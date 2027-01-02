import { serverOnlyAlias } from '../../scripts/lib/vitest-server-runtime.mjs';
import { configDefaults, defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';
import path from 'node:path';

export default defineConfig({
  plugins: [tsconfigPaths({ ignoreConfigErrors: true })],
  resolve: {
    alias: [
      serverOnlyAlias,
      // `shared` imports this through the package export (built output) while the tests here
      // resolve the source; one module id lets a test double reach both.
      {
        find: /^@alga-psa\/authorization\/recordMutationAuthorization$/,
        replacement: path.resolve(__dirname, '../authorization/src/recordMutationAuthorization.ts'),
      },
      { find: /^next\/server$/, replacement: path.resolve(__dirname, '../../node_modules/next/server.js') },
      {
        find: /^@alga-psa\/product-extension-actions$/,
        replacement: path.resolve(__dirname, '../product-extension-actions/oss/entry.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    // The DataTable suites render whole lists and pass 5s on a busy CI runner.
    testTimeout: 20000,
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: [...configDefaults.exclude, '**/*.db.test.{ts,tsx}'],
    sequence: { concurrent: false, shuffle: false },
    coverage: { enabled: false },
    // Inline next-auth/@auth/core/next so vite transforms them and the
    // next/server alias below applies to next-auth's internal `import
    // "next/server"`. Mirrors the billing package config.
    server: {
      deps: {
        inline: ['next-auth', '@auth/core', 'next'],
      },
    },
  },
});
