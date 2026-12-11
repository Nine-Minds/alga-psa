import { serverOnlyAlias } from '../../scripts/lib/vitest-server-runtime.mjs';
import { defineConfig } from 'vitest/config';
import path from 'path';
import tsconfigPaths from 'vite-tsconfig-paths';
import { exportedSourceAliases } from '../../scripts/lib/vitest-exported-source-aliases.mjs';

export default defineConfig({
  plugins: [
    tsconfigPaths({
      projects: [path.resolve(__dirname, '../../tsconfig.base.json')],
    }),
  ],
  test: {
    environment: 'jsdom',
    env: {
      NODE_ENV: 'test',
    },
    setupFiles: [path.resolve(__dirname, './src/test/setup.ts')],
    include: ['src/**/*.test.{ts,tsx}'],
    // DB-backed suites run in the workspace DB lane (server/vitest.workspace-db.config.ts).
    exclude: ['**/node_modules/**', '**/*.db.test.?(c|m)[jt]s?(x)'],
    testTimeout: 20000,
    sequence: { concurrent: false, shuffle: false },
    coverage: { enabled: false },
    server: {
      deps: {
        inline: ['next-auth', '@auth/core', 'next'],
      },
    },
  },
  resolve: {
    alias: [
      serverOnlyAlias,
      // CE stubs for @enterprise/* (the edition-swapped seam); tests that need the EE component mock it explicitly.
      { find: /^@enterprise\/(.*)$/, replacement: path.resolve(__dirname, '../ee/src/$1') },
      { find: /^next\/server$/, replacement: path.resolve(__dirname, '../../node_modules/next/server.js') },
      { find: /^@alga-psa\/ui$/, replacement: path.resolve(__dirname, '../ui/src/index.ts') },
      { find: /^@alga-psa\/ui\/(.*)$/, replacement: path.resolve(__dirname, '../ui/src/$1') },
      { find: /^@alga-psa\/list-views$/, replacement: path.resolve(__dirname, '../list-views/src/index.ts') },
      { find: /^@alga-psa\/list-views\/(actions|components|hooks)$/, replacement: path.resolve(__dirname, '../list-views/src/$1/index.ts') },
      { find: /^@alga-psa\/list-views\/(.*)$/, replacement: path.resolve(__dirname, '../list-views/src/$1') },
      { find: /^@alga-psa\/types$/, replacement: path.resolve(__dirname, '../types/src/index.ts') },
      { find: /^@alga-psa\/types\/(.*)$/, replacement: path.resolve(__dirname, '../types/src/$1') },
      { find: /^@alga-psa\/event-schemas$/, replacement: path.resolve(__dirname, '../event-schemas/src/index.ts') },
      { find: /^@alga-psa\/event-schemas\/(.*)$/, replacement: path.resolve(__dirname, '../event-schemas/src/$1') },
      { find: /^@alga-psa\/db$/, replacement: path.resolve(__dirname, '../db/src/index.ts') },
      { find: /^@alga-psa\/db\/tenant$/, replacement: path.resolve(__dirname, '../db/src/lib/tenant.ts') },
      { find: /^@alga-psa\/db\/admin$/, replacement: path.resolve(__dirname, '../db/src/lib/admin.ts') },
      { find: /^@alga-psa\/db\/reassignTicketResources$/, replacement: path.resolve(__dirname, '../db/src/lib/reassignTicketResources.ts') },
      { find: /^@alga-psa\/db\/models$/, replacement: path.resolve(__dirname, '../db/src/models/index.ts') },
      { find: /^@alga-psa\/db\/models\/(.*)$/, replacement: path.resolve(__dirname, '../db/src/models/$1') },
      // db/testing is the shared test-double layer and lives at src/testing, not
      // src/lib. It must precede the catch-all below, which assumes every other
      // @alga-psa/db subpath is under src/lib and would rewrite it to a missing file.
      { find: /^@alga-psa\/db\/testing$/, replacement: path.resolve(__dirname, '../db/src/testing/index.ts') },
      { find: /^@alga-psa\/db\/(.*)$/, replacement: path.resolve(__dirname, '../db/src/lib/$1') },
      { find: /^@alga-psa\/formatting$/, replacement: path.resolve(__dirname, '../formatting/src/index.ts') },
      { find: /^@alga-psa\/formatting\/(.*)$/, replacement: path.resolve(__dirname, '../formatting/src/$1') },
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../core/src/index.ts') },
      // The published subpaths come from core's exports map (config/deletion lives outside src/lib);
      // the patterns below only cover unexported test-time paths.
      ...exportedSourceAliases('@alga-psa/core', path.resolve(__dirname, '../core')),
      { find: /^@alga-psa\/core\/context\/(.*)$/, replacement: path.resolve(__dirname, '../core/src/context/$1') },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: path.resolve(__dirname, '../core/src/lib/$1') },
      { find: /^@alga-psa\/auth$/, replacement: path.resolve(__dirname, '../auth/src/index.ts') },
      { find: /^@alga-psa\/auth\/sso\/entry$/, replacement: path.resolve(__dirname, '../auth/src/components/SsoProviderButtons.tsx') },
      // Published from src/lib, which the catch-all below would rewrite to a missing src/<name>.
      { find: /^@alga-psa\/auth\/localizeActionError$/, replacement: path.resolve(__dirname, '../auth/src/lib/localizeActionError.ts') },
      { find: /^@alga-psa\/auth\/(.*)$/, replacement: path.resolve(__dirname, '../auth/src/$1') },
      { find: /^@alga-psa\/clients$/, replacement: path.resolve(__dirname, '../clients/src/index.ts') },
      { find: /^@alga-psa\/clients\/(.*)$/, replacement: path.resolve(__dirname, '../clients/src/$1') },
      { find: /^@alga-psa\/product-extension-actions$/, replacement: path.resolve(__dirname, '../product-extension-actions/index.ts') },
      { find: /^@alga-psa\/product-extension-actions\/(.*)$/, replacement: path.resolve(__dirname, '../product-extension-actions/$1') },
      { find: /^@alga-psa\/product-extension-initialization$/, replacement: path.resolve(__dirname, '../product-extension-initialization/index.ts') },
      { find: /^@alga-psa\/product-extension-initialization\/(.*)$/, replacement: path.resolve(__dirname, '../product-extension-initialization/$1') },
      { find: /^@alga-psa\/product-extensions$/, replacement: path.resolve(__dirname, '../product-extensions/index.ts') },
      { find: /^@alga-psa\/product-extensions\/(.*)$/, replacement: path.resolve(__dirname, '../product-extensions/$1') },
      { find: /^@alga-psa\/product-extensions-pages$/, replacement: path.resolve(__dirname, '../product-extensions-pages/oss/list.tsx') },
      { find: /^@alga-psa\/product-extensions-pages\/(.*)$/, replacement: path.resolve(__dirname, '../product-extensions-pages/$1') },
      { find: /^@alga-psa\/reference-data$/, replacement: path.resolve(__dirname, '../reference-data/src/index.ts') },
      { find: /^@alga-psa\/reference-data\/(.*)$/, replacement: path.resolve(__dirname, '../reference-data/src/$1') },
      { find: /^@alga-psa\/tags$/, replacement: path.resolve(__dirname, '../tags/src/index.ts') },
      { find: /^@alga-psa\/tags\/(.*)$/, replacement: path.resolve(__dirname, '../tags/src/$1') },
      { find: /^@alga-psa\/teams$/, replacement: path.resolve(__dirname, '../teams/src/index.ts') },
      { find: /^@alga-psa\/teams\/(.*)$/, replacement: path.resolve(__dirname, '../teams/src/$1') },
      { find: /^@alga-psa\/tickets$/, replacement: path.resolve(__dirname, './src/index.ts') },
      { find: /^@alga-psa\/tickets\/(.*)$/, replacement: path.resolve(__dirname, './src/$1') },
      { find: /^@alga-psa\/user-composition$/, replacement: path.resolve(__dirname, '../user-composition/src/index.ts') },
      { find: /^@alga-psa\/user-composition\/(.*)$/, replacement: path.resolve(__dirname, '../user-composition/src/$1') },
      { find: /^@alga-psa\/shared$/, replacement: path.resolve(__dirname, '../../shared') },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      { find: /^@shared$/, replacement: path.resolve(__dirname, '../../shared') },
      { find: /^@shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
    ],
  },
});
