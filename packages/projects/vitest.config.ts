import { serverOnlyAlias } from '../../scripts/lib/vitest-server-runtime.mjs';
import { defineConfig } from 'vitest/config';
import path from 'path';
import { exportedSourceAliases } from '../../scripts/lib/vitest-exported-source-aliases.mjs';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    // *.db.test.ts files run in the workspace database runner (scripts/run-workspace-db-tests.mjs).
    exclude: ['**/node_modules/**', '**/*.db.test.{ts,tsx}'],
    setupFiles: [path.resolve(__dirname, './vitest.setup.ts')],
    sequence: { concurrent: false, shuffle: false },
    coverage: { enabled: false },
    // Inline next-auth/@auth/core/next so vite transforms them and the next/server
    // alias below actually applies to next-auth's internal `import "next/server"`.
    // Without this the deps stay external, Node resolves next/server itself, and a
    // fresh CI install fails ("Cannot find module next/server"). Matches tickets.
    server: {
      deps: {
        inline: ['next-auth', '@auth/core', 'next'],
      },
    },
  },
  resolve: {
    alias: [
      serverOnlyAlias,
      // next-auth's lib/env.js does `import { NextRequest } from "next/server"`;
      // under a fresh CI install vite can't resolve the extensionless builtin
      // specifier ("Cannot find module next/server ... Did you mean next/server.js?"),
      // which collapsed the TaskForm* suites. Point it at the real file, matching
      // the alias tickets/integrations already carry.
      { find: /^next\/server$/, replacement: path.resolve(__dirname, '../../node_modules/next/server.js') },
      { find: /^@alga-psa\/list-views$/, replacement: path.resolve(__dirname, '../list-views/src/index.ts') },
      { find: /^@alga-psa\/list-views\/(actions|components|hooks)$/, replacement: path.resolve(__dirname, '../list-views/src/$1/index.ts') },
      { find: /^@alga-psa\/list-views\/(.*)$/, replacement: path.resolve(__dirname, '../list-views/src/$1') },
      { find: /^@alga-psa\/types$/, replacement: path.resolve(__dirname, '../types/src/index.ts') },
      // TaskForm imports `./billing/ProjectPaymentWarningBanner`, which is being
      // moved to @alga-psa/billing on this branch. Until TaskForm's import is
      // updated, point the specifier at a null-render test stub so the TaskForm*
      // suites stay green and isolated from billing server actions.
      {
        find: /^.*\/billing\/ProjectPaymentWarningBanner$/,
        replacement: path.resolve(__dirname, 'src/components/__tests__/__mocks__/ProjectPaymentWarningBanner.tsx'),
      },
      { find: /^@alga-psa\/types\/(.*)$/, replacement: path.resolve(__dirname, '../types/src/$1') },
      // Resolve workspace packages (including self-references) from src so
      // tests do not depend on built dist output.
      { find: /^@alga-psa\/projects\/(.*)$/, replacement: `${path.resolve(__dirname, 'src')}/$1` },
      { find: /^@alga-psa\/ui$/, replacement: path.resolve(__dirname, '../ui/src/index.ts') },
      { find: /^@alga-psa\/db\/admin$/, replacement: path.resolve(__dirname, '../db/src/lib/admin.ts') },
      // Published @alga-psa/core subpaths come from its exports map (capability
      // and config/deletion live outside src/lib).
      ...exportedSourceAliases('@alga-psa/core', path.resolve(__dirname, '../core')),
      // @alga-psa/core's i18n exports live under src/lib for the same reason.
      {
        find: /^@alga-psa\/core\/i18n\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src/lib/i18n')}/$1`,
      },
      // @alga-psa/db's exports put tenant, connection and workDate under src/lib;
      // the generic workspace rule below would resolve them to src/<name>.
      { find: /^@alga-psa\/db\/models$/, replacement: path.resolve(__dirname, '../db/src/models/index.ts') },
      { find: /^@alga-psa\/db\/models\/(.*)$/, replacement: `${path.resolve(__dirname, '../db/src/models')}/$1` },
      { find: /^@alga-psa\/db\/(.*)$/, replacement: `${path.resolve(__dirname, '../db/src/lib')}/$1` },
      {
        find: /^@alga-psa\/auth\/sso\/entry$/,
        replacement: path.resolve(__dirname, '../auth/src/components/SsoProviderButtons.tsx'),
      },
      { find: /^@alga-psa\/auth$/, replacement: path.resolve(__dirname, '../auth/src/index.ts') },
      { find: /^@alga-psa\/auth\/session$/, replacement: path.resolve(__dirname, '../auth/src/lib/session.ts') },
      { find: /^@alga-psa\/auth\/localizeActionError$/, replacement: path.resolve(__dirname, '../auth/src/lib/localizeActionError.ts') },
      { find: /^@alga-psa\/auth\/rbac$/, replacement: path.resolve(__dirname, '../auth/src/lib/rbac.ts') },
      { find: /^@alga-psa\/auth\/withAuth$/, replacement: path.resolve(__dirname, '../auth/src/lib/withAuth.ts') },
      { find: /^@alga-psa\/auth\/apiAuth$/, replacement: path.resolve(__dirname, '../auth/src/lib/apiAuth.ts') },
      {
        find: /^@alga-psa\/auth\/types\/next-auth$/,
        replacement: path.resolve(__dirname, '../auth/src/types/next-auth.ts'),
      },
      {
        find: /^@alga-psa\/auth\/nextAuthOptions$/,
        replacement: path.resolve(__dirname, '../auth/src/lib/nextAuthOptions.ts'),
      },
      {
        find: /^@alga-psa\/auth\/getCurrentUser$/,
        replacement: path.resolve(__dirname, '../auth/src/lib/getCurrentUser.ts'),
      },
      { find: /^@alga-psa\/auth\/(.*)$/, replacement: `${path.resolve(__dirname, '../auth/src')}/$1` },
      {
        find: /^@alga-psa\/product-extension-actions$/,
        replacement: path.resolve(__dirname, '../product-extension-actions/oss/entry.ts'),
      },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: `${path.resolve(__dirname, '../../shared')}/$1` },
      { find: /^@enterprise$/, replacement: path.resolve(__dirname, '../ee/src/index.ts') },
      { find: /^@enterprise\/(.*)$/, replacement: `${path.resolve(__dirname, '../ee/src')}/$1` },
      { find: /^@alga-psa\/([^/]+)\/(.*)$/, replacement: `${path.resolve(__dirname, '..')}/$1/src/$2` },
      { find: /^@alga-psa\/([^/]+)$/, replacement: `${path.resolve(__dirname, '..')}/$1/src` },
      { find: '@shared', replacement: path.resolve(__dirname, '../../shared') },
    ],
  },
});
