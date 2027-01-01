import { defineConfig } from 'vitest/config';
import path from 'path';
import { serverOnlyAlias } from '../../scripts/lib/vitest-server-runtime.mjs';

export default defineConfig({
  // Match Next's automatic JSX runtime so components can render without importing React.
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    // DB suites run through the workspace DB runner (scripts/run-workspace-db-tests.mjs).
    exclude: ['**/node_modules/**', '**/*.db.test.{ts,tsx}'],
    sequence: { concurrent: false, shuffle: false },
    coverage: { enabled: false },
    // Inline next-auth/@auth/core/next so vite transforms them and the
    // next/server alias below applies to next-auth's internal `import
    // "next/server"`. Without it any suite in this package that reaches
    // @alga-psa/auth unmocked — the report views import their server actions —
    // fails to collect with "Cannot find module next/server". Mirrors the
    // clients/billing/client-portal package configs.
    server: {
      deps: {
        inline: ['next-auth', '@auth/core', 'next'],
      },
    },
  },
  resolve: {
    alias: [
      serverOnlyAlias,
      { find: /^next\/server$/, replacement: path.resolve(__dirname, '../../node_modules/next/server.js') },
      // Subpath-only package whose bare specifier has no runtime entry; the
      // edition-neutral OSS entry is what the other package configs resolve.
      { find: /^@alga-psa\/product-extension-actions$/, replacement: path.resolve(__dirname, '../product-extension-actions/oss/entry.ts') },
      // Mount the source components and context together instead of requiring a prebuilt Clients package.
      { find: /^@alga-psa\/clients\/components\/clients\/ClientQuickView$/, replacement: path.resolve(__dirname, '../clients/src/components/clients/ClientQuickView.tsx') },
      { find: /^@alga-psa\/clients\/components\/contacts\/ContactDetailsView$/, replacement: path.resolve(__dirname, '../clients/src/components/contacts/ContactDetailsView.tsx') },
      { find: /^@alga-psa\/clients\/context\/ClientCrossFeatureContext$/, replacement: path.resolve(__dirname, '../clients/src/context/ClientCrossFeatureContext.tsx') },
      // Plain list-query bodies behind loadReferenceLists: subpaths the packages' exports maps do not list.
      { find: /^@alga-psa\/reference-data\/lib\/(.*)$/, replacement: path.resolve(__dirname, '../reference-data/src/lib/$1') },
      { find: /^@alga-psa\/tags\/lib\/(.*)$/, replacement: path.resolve(__dirname, '../tags/src/lib/$1') },
      { find: /^@alga-psa\/projects\/lib\/(.*)$/, replacement: path.resolve(__dirname, '../projects/src/lib/$1') },
      // Server loaders import single clients action modules (never the /actions barrel, which lint
      // forbids); the exports map lists only a few, so resolve them to source as tsconfig paths do.
      { find: /^@alga-psa\/clients\/actions\/(.*)$/, replacement: path.resolve(__dirname, '../clients/src/actions/$1') },
      // @alga-psa/types resolves to its dist build, which a run of this
      // package's tests does not produce: a constant added to the package
      // (WARRANTY_AGING_MINIMUM_TIER) reads as undefined against a stale dist,
      // which locks the report card nothing else would explain. Source, like
      // every other workspace package aliased here.
      { find: /^@alga-psa\/types$/, replacement: path.resolve(__dirname, '../types/src/index.ts') },
      { find: /^@alga-psa\/ui$/, replacement: path.resolve(__dirname, '../ui/src/index.ts') },
      { find: /^@alga-psa\/ui\/(.*)$/, replacement: path.resolve(__dirname, '../ui/src/$1') },
      { find: /^@alga-psa\/scheduling$/, replacement: path.resolve(__dirname, '../scheduling/src/index.ts') },
      { find: /^@alga-psa\/scheduling\/(.*)$/, replacement: path.resolve(__dirname, '../scheduling/src/$1') },
      { find: /^@alga-psa\/reporting$/, replacement: path.resolve(__dirname, '../reporting/src/index.ts') },
      { find: /^@alga-psa\/reporting\/(.*)$/, replacement: path.resolve(__dirname, '../reporting/src/$1') },
      // The provider's deep feature imports (billing wizard/dialog/hour-blocks,
      // tickets quick-add, opportunities tab, surveys card) are subpaths the
      // packages' exports maps do not list; tsconfig paths resolve them for
      // tsc/Next, and these aliases do the same for vitest.
      { find: /^@alga-psa\/billing$/, replacement: path.resolve(__dirname, '../billing/src/index.ts') },
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: path.resolve(__dirname, '../billing/src/$1') },
      { find: /^@alga-psa\/assets\/(.*)$/, replacement: path.resolve(__dirname, '../assets/src/$1') },
      { find: /^@alga-psa\/tickets$/, replacement: path.resolve(__dirname, '../tickets/src/index.ts') },
      { find: /^@alga-psa\/tickets\/(.*)$/, replacement: path.resolve(__dirname, '../tickets/src/$1') },
      { find: /^@alga-psa\/inventory\/(.*)$/, replacement: path.resolve(__dirname, '../inventory/src/$1') },
      { find: /^@alga-psa\/opportunities$/, replacement: path.resolve(__dirname, '../opportunities/src/index.ts') },
      { find: /^@alga-psa\/opportunities\/(.*)$/, replacement: path.resolve(__dirname, '../opportunities/src/$1') },
      { find: /^@alga-psa\/surveys$/, replacement: path.resolve(__dirname, '../surveys/src/index.ts') },
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: path.resolve(__dirname, '../surveys/src/$1') },
      { find: /^@alga-psa\/sla$/, replacement: path.resolve(__dirname, '../sla/src/index.ts') },
      { find: /^@alga-psa\/sla\/(.*)$/, replacement: path.resolve(__dirname, '../sla/src/$1') },
      // CE stubs for @enterprise/* (the edition-swapped seam), as the tickets package does.
      { find: /^@enterprise$/, replacement: path.resolve(__dirname, '../ee/src/index.ts') },
      { find: /^@enterprise\/(.*)$/, replacement: `${path.resolve(__dirname, '../ee/src')}/$1` },
      // The client ticket tab's tag actions and hooks, same reason.
      { find: /^@alga-psa\/tags$/, replacement: path.resolve(__dirname, '../tags/src/index.ts') },
      { find: /^@alga-psa\/tags\/(.*)$/, replacement: path.resolve(__dirname, '../tags/src/$1') },
      { find: /^@alga-psa\/documents$/, replacement: path.resolve(__dirname, '../documents/src/index.ts') },
      { find: /^@alga-psa\/documents\/(.*)$/, replacement: path.resolve(__dirname, '../documents/src/$1') },
      { find: /^@alga-psa\/projects$/, replacement: path.resolve(__dirname, '../projects/src/index.ts') },
      { find: /^@alga-psa\/projects\/(.*)$/, replacement: path.resolve(__dirname, '../projects/src/$1') },
      { find: /^@alga-psa\/workflow-streams$/, replacement: path.resolve(__dirname, '../workflow-streams/src/index.ts') },
      { find: /^@alga-psa\/workflow-streams\/(.*)$/, replacement: path.resolve(__dirname, '../workflow-streams/src/$1') },
      { find: /^@alga-psa\/core\/capability\/keys$/, replacement: path.resolve(__dirname, '../core/src/lib/capabilityKeys.ts') },
      { find: /^@alga-psa\/core\/capability\/server$/, replacement: path.resolve(__dirname, '../core/src/capability/server.ts') },
      { find: /^@alga-psa\/core\/constants\/(.*)$/, replacement: `${path.resolve(__dirname, '../core/src/constants')}/$1` },
      { find: /^@alga-psa\/core\/config\/(.*)$/, replacement: `${path.resolve(__dirname, '../core/src/config')}/$1` },
      { find: /^@alga-psa\/core\/context\/(.*)$/, replacement: `${path.resolve(__dirname, '../core/src/context')}/$1` },
      { find: /^@alga-psa\/core\/server$/, replacement: path.resolve(__dirname, '../core/src/server.ts') },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: `${path.resolve(__dirname, '../core/src/lib')}/$1` },
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../core/src/index.ts') },
      { find: /^@alga-psa\/db\/models$/, replacement: path.resolve(__dirname, '../db/src/models/index.ts') },
      { find: /^@alga-psa\/db\/models\/(.*)$/, replacement: `${path.resolve(__dirname, '../db/src/models')}/$1` },
      { find: /^@alga-psa\/db\/(.*)$/, replacement: `${path.resolve(__dirname, '../db/src/lib')}/$1` },
      { find: /^@alga-psa\/db$/, replacement: path.resolve(__dirname, '../db/src/index.ts') },
      { find: /^@alga-psa\/types\/(.*)$/, replacement: `${path.resolve(__dirname, '../types/src')}/$1` },
      { find: /^@alga-psa\/auth\/sso\/entry$/, replacement: path.resolve(__dirname, '../auth/src/components/SsoProviderButtons.tsx') },
      { find: /^@alga-psa\/auth$/, replacement: path.resolve(__dirname, '../auth/src/index.ts') },
      { find: /^@alga-psa\/auth\/session$/, replacement: path.resolve(__dirname, '../auth/src/lib/session.ts') },
      { find: /^@alga-psa\/auth\/rbac$/, replacement: path.resolve(__dirname, '../auth/src/lib/rbac.ts') },
      { find: /^@alga-psa\/auth\/withAuth$/, replacement: path.resolve(__dirname, '../auth/src/lib/withAuth.ts') },
      { find: /^@alga-psa\/auth\/apiAuth$/, replacement: path.resolve(__dirname, '../auth/src/lib/apiAuth.ts') },
      { find: /^@alga-psa\/auth\/types\/next-auth$/, replacement: path.resolve(__dirname, '../auth/src/types/next-auth.ts') },
      { find: /^@alga-psa\/auth\/nextAuthOptions$/, replacement: path.resolve(__dirname, '../auth/src/lib/nextAuthOptions.ts') },
      { find: /^@alga-psa\/auth\/getCurrentUser$/, replacement: path.resolve(__dirname, '../auth/src/lib/getCurrentUser.ts') },
      { find: /^@alga-psa\/auth\/(.*)$/, replacement: `${path.resolve(__dirname, '../auth/src')}/$1` },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: `${path.resolve(__dirname, '../../shared')}/$1` },
      { find: /^@shared\/(.*)$/, replacement: `${path.resolve(__dirname, '../../shared')}/$1` },
      { find: '@shared', replacement: path.resolve(__dirname, '../../shared') },
      { find: /^@alga-psa\/([^/]+)\/(.*)$/, replacement: `${path.resolve(__dirname, '..')}/$1/src/$2` },
      { find: /^@alga-psa\/([^/]+)$/, replacement: `${path.resolve(__dirname, '..')}/$1/src` },
    ],
  },
});
