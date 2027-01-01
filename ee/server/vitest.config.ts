import { defineConfig } from 'vitest/config';
import fs from 'fs';
import path from 'path';
import { exportedSourceAliases } from '../../scripts/lib/vitest-exported-source-aliases.mjs';
import { serverOnlyAlias } from '../../scripts/lib/vitest-server-runtime.mjs';

const EE_SRC = path.resolve(__dirname, './src');
const CE_SRC = path.resolve(__dirname, '../../server/src');
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

/**
 * Resolve a bare `@/<subpath>` against the EE source root, then the CE app
 * source root, by asking the filesystem which one actually exists.
 *
 * This replaces a hand-maintained allowlist of `@/lib/db/db`, `@/config/*`,
 * `@/models/*` and a dozen more. That allowlist had to grow every time a test
 * reached a new `server/src` subdirectory, and a missing entry did not fail
 * loudly: the generic `@/` rule silently resolved the specifier into
 * `ee/server/src`, where it 404ed. One missing `@/lib/actions/*` entry took out
 * the whole enterprise-unit-2 shard at collection, which in turn emptied the
 * repository test inventory. EE still wins wherever it defines the module --
 * `ee/server/src/lib/actions` exists and must keep shadowing the CE copy -- so
 * order matters here, not the enumeration.
 */
function resolveEeThenCe(subpath: string): string | undefined {
  for (const root of [EE_SRC, CE_SRC]) {
    const base = path.resolve(root, subpath);
    for (const candidate of [base, ...EXTENSIONS.map(ext => base + ext),
      ...EXTENSIONS.map(ext => path.join(base, `index${ext}`))]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return undefined;
}

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./src/__tests__/setup.ts'],
    globalSetup: ['./vitest.globalSetup.js'],
    isolate: true,
    sequence: {
      concurrent: false,
      shuffle: true
    },
    pool: 'forks',
    // Vitest 4 removed poolOptions.singleFork: files run one at a time, each
    // in a fresh fork (isolate: true).
    fileParallelism: false,
    maxWorkers: 1,
    logHeapUsage: true,
    testTimeout: 30000, // Increased for integration tests
    server: {
      deps: {
        inline: [
          'next-auth',
          '@auth/core',
          'next',
        ],
      },
    },
    include: [
      'src/__tests__/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'src/__tests__/**/*.playwright.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'src/components/**/__tests__/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'
    ]
  },
  resolve: {
    alias: [
      // packages/auth imports 'server-only'; map it to the empty stub like the other package configs.
      serverOnlyAlias,
      // EE alias used in code/tests.
      { find: /^@ee\/(.*)$/, replacement: `${path.resolve(__dirname, './src')}/$1` },
      { find: /^@alga-psa\/core\/capability\/server$/, replacement: path.resolve(__dirname, '../../packages/core/src/capability/server.ts') },
      // The authorization kernel from source, so a test sees the resolver and read-scope code of this checkout, not a stale dist.
      { find: /^@alga-psa\/authorization$/, replacement: path.resolve(__dirname, '../../packages/authorization/src/index.ts') },
      { find: /^@alga-psa\/authorization\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/authorization/src')}/$1` },
      { find: /^@alga-psa\/co-managed$/, replacement: path.resolve(__dirname, '../../packages/co-managed/src/index.ts') },
      { find: /^@alga-psa\/co-managed\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/co-managed/src')}/$1` },
      { find: /^@enterprise$/, replacement: `${path.resolve(__dirname, '../../packages/ee/src/index.ts')}` },
      { find: /^@enterprise\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/ee/src')}/$1` },

      // Match tsconfig-style subpath overrides before the generic `@/` mapping.
      { find: /^@\/lib\/db\/db$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/db/db.tsx')}` },
      { find: /^@\/lib\/db\/index$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/db/index.ts')}` },
      { find: /^@\/lib\/mcp\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/mcp')}/$1` },
      { find: /^@\/lib\/tenant$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/tenant.ts')}` },
      { find: /^@\/lib\/iap\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/iap')}/$1` },
      { find: /^@\/lib\/storage\/providers\/StorageProvider$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/storage/providers/StorageProvider.ts')}` },
      { find: /^@\/lib\/observability\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/observability')}/$1` },
      { find: /^@\/lib\/services\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/services')}/$1` },
      // tsconfig's `@/lib/*` falls back to server/src/lib; these subtrees exist only there.
      { find: /^@\/lib\/api\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/api')}/$1` },
      { find: /^@\/lib\/analytics\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/lib/analytics')}/$1` },
      { find: /^@\/config\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/config')}/$1` },
      { find: /^@\/utils\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/utils')}/$1` },
      { find: /^@\/interfaces\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/interfaces')}/$1` },
      { find: /^@\/models\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/models')}/$1` },
      { find: /^@\/services\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/services')}/$1` },
      { find: /^@\/hooks\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/hooks')}/$1` },
      { find: /^@\/constants\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/constants')}/$1` },
      { find: /^@\/context\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/context')}/$1` },
      { find: /^@\/middleware\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/middleware')}/$1` },
      { find: /^@\/pages\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/pages')}/$1` },
      { find: /^@\/components\/(.*)$/, replacement: `${path.resolve(__dirname, '../../server/src/components')}/$1` },

      // Generic `@/` => EE source if it exists there, else the CE app source.
      // The explicit entries above still win; this only catches what they miss,
      // so adding a new `server/src` subdirectory no longer breaks collection.
      {
        find: /^@\/(.*)$/,
        replacement: '$1',
        customResolver(subpath: string) {
          return resolveEeThenCe(subpath) ?? path.resolve(EE_SRC, subpath);
        },
      },

      // Root shared + server imports.
      { find: /^@shared\/(.*)$/, replacement: `${path.resolve(__dirname, '../../shared')}/$1` },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: `${path.resolve(__dirname, '../../shared')}/$1` },
      { find: /^@alga-psa\/workflow-streams$/, replacement: `${path.resolve(__dirname, '../../packages/workflow-streams/src/streams/index.ts')}` },
      // Resolve the EE workflows package from source so tests do not need its dist build.
      { find: /^@alga-psa\/workflows(\/.*)?$/, replacement: `${path.resolve(__dirname, '../packages/workflows/src')}$1` },
      { find: /^@alga-psa\/ui\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/ui/src')}/$1` },
      { find: /^@alga-psa\/ui$/, replacement: `${path.resolve(__dirname, '../../packages/ui/src/index.ts')}` },
      { find: /^@alga-psa\/billing$/, replacement: `${path.resolve(__dirname, '../../packages/billing/src/index.ts')}` },
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/billing/src')}/$1` },
      { find: /^@alga-psa\/opportunities$/, replacement: `${path.resolve(__dirname, '../../packages/opportunities/src/index.ts')}` },
      { find: /^@alga-psa\/opportunities\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/opportunities/src')}/$1` },
      // Main imports tenancy subpaths its package.json does not export (or exports from a dist nothing builds);
      // tsconfig paths map them to src, but vitest does not read tsconfig.
      { find: /^@alga-psa\/tenancy\/server$/, replacement: `${path.resolve(__dirname, '../../packages/tenancy/src/server.ts')}` },
      { find: /^@alga-psa\/inventory\/lib\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/inventory/src/lib')}/$1` },
      { find: /^@alga-psa\/tenancy\/lib\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/tenancy/src/lib')}/$1` },
      { find: /^@alga-psa\/tenancy\/actions$/, replacement: `${path.resolve(__dirname, '../../packages/tenancy/src/actions/index.ts')}` },
      { find: /^@alga-psa\/tags$/, replacement: `${path.resolve(__dirname, '../../packages/tags/src/index.ts')}` },
      { find: /^@alga-psa\/tags\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/tags/src')}/$1` },
      { find: /^@alga-psa\/integrations$/, replacement: `${path.resolve(__dirname, '../../packages/integrations/src/index.ts')}` },
      { find: /^@alga-psa\/integrations\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/integrations/src')}/$1` },
      { find: /^@alga-psa\/event-bus$/, replacement: `${path.resolve(__dirname, '../../packages/event-bus/src/index.ts')}` },
      { find: /^@alga-psa\/event-bus\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/event-bus/src')}/$1` },
      { find: /^@alga-psa\/scheduling$/, replacement: `${path.resolve(__dirname, '../../packages/scheduling/src/index.ts')}` },
      { find: /^@alga-psa\/scheduling\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/scheduling/src')}/$1` },
      { find: /^@alga-psa\/documents$/, replacement: `${path.resolve(__dirname, '../../packages/documents/src/index.ts')}` },
      { find: /^@alga-psa\/documents\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/documents/src')}/$1` },
      { find: /^@alga-psa\/storage$/, replacement: `${path.resolve(__dirname, '../../packages/storage/src/index.ts')}` },
      { find: /^@alga-psa\/storage\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/storage/src')}/$1` },
      { find: /^@alga-psa\/ee-stubs$/, replacement: `${path.resolve(__dirname, './src/index.ts')}` },
      { find: /^@alga-psa\/ee-stubs\/(.*)$/, replacement: `${path.resolve(__dirname, './src')}/$1` },
      { find: /^@alga-psa\/clients$/, replacement: `${path.resolve(__dirname, '../../packages/clients/src/index.ts')}` },
      { find: /^@alga-psa\/clients\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/clients/src')}/$1` },
      { find: /^@alga-psa\/tickets$/, replacement: `${path.resolve(__dirname, '../../packages/tickets/src/index.ts')}` },
      { find: /^@alga-psa\/tickets\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/tickets/src')}/$1` },
      { find: /^@alga-psa\/reference-data\/(actions|components)$/, replacement: `${path.resolve(__dirname, '../../packages/reference-data/src')}/$1/index.ts` },
      { find: /^@alga-psa\/projects$/, replacement: `${path.resolve(__dirname, '../../packages/projects/src/index.ts')}` },
      { find: /^@alga-psa\/projects\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/projects/src')}/$1` },
      { find: /^@alga-psa\/teams$/, replacement: `${path.resolve(__dirname, '../../packages/teams/src/index.ts')}` },
      { find: /^@alga-psa\/teams\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/teams/src')}/$1` },
      { find: /^@alga-psa\/assets$/, replacement: `${path.resolve(__dirname, '../../packages/assets/src/index.ts')}` },
      { find: /^@alga-psa\/assets\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/assets/src')}/$1` },
      { find: /^@alga-psa\/surveys$/, replacement: `${path.resolve(__dirname, '../../packages/surveys/src/index.ts')}` },
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/surveys/src')}/$1` },
      { find: /^@alga-psa\/notifications$/, replacement: `${path.resolve(__dirname, '../../packages/notifications/src/index.ts')}` },
      { find: /^@alga-psa\/notifications\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/notifications/src')}/$1` },
      { find: /^@alga-psa\/product-extension-actions$/, replacement: `${path.resolve(__dirname, '../../packages/product-extension-actions/oss/entry.ts')}` },
      // EE tests exercise the EE service-principal boundary.
      { find: /^@product\/service-principals\/entry$/, replacement: `${path.resolve(__dirname, '../../packages/product-service-principals/ee/entry.ts')}` },
      { find: /^@product\/service-principals\/types$/, replacement: `${path.resolve(__dirname, '../../packages/product-service-principals/types.ts')}` },
      { find: /^@product\/billing\/entry$/, replacement: `${path.resolve(__dirname, '../../packages/product-billing/oss/entry.tsx')}` },
      // Service principals: EE tests must resolve the EE entry, as the build does.
      { find: /^@product\/service-principals\/entry$/, replacement: `${path.resolve(__dirname, '../../packages/product-service-principals/ee/entry.ts')}` },
      { find: /^@product\/service-principals\/types$/, replacement: `${path.resolve(__dirname, '../../packages/product-service-principals/types.ts')}` },
      { find: /^@product\/service-principals\/ee\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/product-service-principals/ee')}/$1` },
      { find: /^@alga-psa\/user-composition$/, replacement: `${path.resolve(__dirname, '../../packages/user-composition/src/index.ts')}` },
      { find: /^@alga-psa\/user-composition\/actions$/, replacement: `${path.resolve(__dirname, '../../packages/user-composition/src/actions/index.ts')}` },
      { find: /^@alga-psa\/user-composition\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/user-composition/src')}/$1` },
      { find: /^@alga-psa\/types$/, replacement: `${path.resolve(__dirname, '../../packages/types/src/index.ts')}` },
      { find: /^@alga-psa\/types\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/types/src')}/$1` },
      { find: /^@alga-psa\/validation$/, replacement: `${path.resolve(__dirname, '../../packages/validation/src/index.ts')}` },
      { find: /^@alga-psa\/validation\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/validation/src')}/$1` },
      { find: /^@alga-psa\/auth$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/index.ts')}` },
      { find: /^@alga-psa\/auth\/sso\/entry$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/components/SsoProviderButtons.tsx')}` },
      { find: /^@alga-psa\/auth\/session$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/session.ts')}` },
      { find: /^@alga-psa\/auth\/rbac$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/rbac.ts')}` },
      { find: /^@alga-psa\/auth\/withAuth$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/withAuth.ts')}` },
      { find: /^@alga-psa\/auth\/apiAuth$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/apiAuth.ts')}` },
      { find: /^@alga-psa\/auth\/types\/next-auth$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/types/next-auth.ts')}` },
      { find: /^@alga-psa\/auth\/lib\/sso\/mspSsoResolution$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/sso/mspSsoResolution.ts')}` },
      { find: /^@alga-psa\/auth\/deviceFingerprint$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/deviceFingerprint.ts')}` },
      { find: /^@alga-psa\/auth\/ipAddress$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/ipAddress.ts')}` },
      { find: /^@alga-psa\/auth\/geolocation$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/geolocation.ts')}` },
      { find: /^@alga-psa\/auth\/twoFactorHelpers$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/twoFactorHelpers.ts')}` },
      { find: /^@alga-psa\/auth\/lib\/mspRememberedEmail$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/mspRememberedEmail.ts')}` },
      { find: /^@alga-psa\/auth\/nextAuthOptions$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/nextAuthOptions.ts')}` },
      { find: /^@alga-psa\/auth\/getCurrentUser$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src/lib/getCurrentUser.ts')}` },
      { find: /^@alga-psa\/auth\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/auth/src')}/$1` },
      { find: /^@alga-psa\/analytics$/, replacement: `${path.resolve(__dirname, '../../packages/analytics/src/index.ts')}` },
      { find: /^@alga-psa\/analytics\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/analytics/src')}/$1` },
      { find: /^@alga-psa\/event-schemas$/, replacement: `${path.resolve(__dirname, '../../packages/event-schemas/src/index.ts')}` },
      { find: /^@alga-psa\/event-schemas\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/event-schemas/src')}/$1` },
      { find: /^@alga-psa\/email$/, replacement: `${path.resolve(__dirname, '../../packages/email/src/index.ts')}` },
      { find: /^@alga-psa\/email\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/email/src')}/$1` },
      // Published subpaths come from core's exports map (config/deletion lives outside src/lib);
      // the catch-all below only covers unexported test-time paths.
      ...exportedSourceAliases('@alga-psa/core', path.resolve(__dirname, '../../packages/core')),
      { find: /^@alga-psa\/core\/server$/, replacement: `${path.resolve(__dirname, '../../packages/core/src/server.ts')}` },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/core/src/lib')}/$1` },
      { find: /^@alga-psa\/core$/, replacement: `${path.resolve(__dirname, '../../packages/core/src/index.ts')}` },
      { find: /^@alga-psa\/db\/testing$/, replacement: `${path.resolve(__dirname, '../../packages/db/src/testing/index.ts')}` },
      { find: /^@alga-psa\/db\/admin$/, replacement: `${path.resolve(__dirname, '../../packages/db/src/lib/admin.ts')}` },
      { find: /^@alga-psa\/db\/models$/, replacement: `${path.resolve(__dirname, '../../packages/db/src/models/index.ts')}` },
      { find: /^@alga-psa\/db\/models\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/db/src/models')}/$1` },
      { find: /^@alga-psa\/db\/(.*)$/, replacement: `${path.resolve(__dirname, '../../packages/db/src/lib')}/$1` },
      { find: /^@alga-psa\/db$/, replacement: `${path.resolve(__dirname, '../../packages/db/src/index.ts')}` },

      // Convenience aliases used by tests/code.
      { find: '@main-server', replacement: path.resolve(__dirname, '../../server/src') },
      { find: '@main-test-utils', replacement: path.resolve(__dirname, '../../server/test-utils') },
      { find: 'server', replacement: path.resolve(__dirname, '../../server') },
      { find: '@product/ext-proxy', replacement: path.resolve(__dirname, '../../packages/product-ext-proxy') },

      // Next.js server stubs for non-Next test runtime (required by next-auth env helpers).
      { find: 'fs', replacement: 'node:fs' },
      { find: 'fs/promises', replacement: 'node:fs/promises' },
      { find: 'next/server', replacement: path.resolve(__dirname, '../../server/src/test/stubs/next-server.ts') },
    ],
  },
  server: {
    fs: {
      allow: [path.resolve(__dirname, '../..')],
    },
  },
});
