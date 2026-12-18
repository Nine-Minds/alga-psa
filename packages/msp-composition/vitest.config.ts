import { defineConfig } from 'vitest/config';
import path from 'path';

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
  },
  resolve: {
    alias: [
      { find: /^@alga-psa\/projects\/actions$/, replacement: path.resolve(__dirname, '../projects/src/actions/index.ts') },
      { find: /^@alga-psa\/projects\/actions\/(.*)$/, replacement: path.resolve(__dirname, '../projects/src/actions/$1') },
      { find: /^@alga-psa\/clients\/components\/clients\/ClientQuickView$/, replacement: path.resolve(__dirname, '../clients/src/components/clients/ClientQuickView.tsx') },
      { find: /^@alga-psa\/clients\/components\/contacts\/ContactDetailsView$/, replacement: path.resolve(__dirname, '../clients/src/components/contacts/ContactDetailsView.tsx') },
      { find: /^@alga-psa\/clients\/components\/clients\/ClientLocations$/, replacement: path.resolve(__dirname, '../clients/src/components/clients/ClientLocations.tsx') },
      { find: /^@alga-psa\/clients\/actions\/clientBillingProfileActions$/, replacement: path.resolve(__dirname, '../clients/src/actions/clientBillingProfileActions.ts') },
      { find: /^@alga-psa\/clients\/lib\/billingHelpers$/, replacement: path.resolve(__dirname, '../clients/src/lib/billingHelpers.ts') },
      { find: /^@alga-psa\/clients\/(.*)$/, replacement: path.resolve(__dirname, '../clients/src/$1') },
      { find: /^@alga-psa\/tags\/(.*)$/, replacement: path.resolve(__dirname, '../tags/src/$1') },
      { find: /^@alga-psa\/user-composition\/(.*)$/, replacement: path.resolve(__dirname, '../user-composition/src/$1') },
      // The clients context subpath's package exports point its "import"
      // condition at a dist build this package's test runs do not produce;
      // resolve it to source like the other aliased workspace packages.
      { find: /^@alga-psa\/clients\/context\/ClientCrossFeatureContext$/, replacement: path.resolve(__dirname, '../clients/src/context/ClientCrossFeatureContext.tsx') },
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
      { find: /^@alga-psa\/opportunities$/, replacement: path.resolve(__dirname, '../opportunities/src/index.ts') },
      { find: /^@alga-psa\/opportunities\/(.*)$/, replacement: path.resolve(__dirname, '../opportunities/src/$1') },
      { find: /^@alga-psa\/surveys$/, replacement: path.resolve(__dirname, '../surveys/src/index.ts') },
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: path.resolve(__dirname, '../surveys/src/$1') },
      { find: /^@alga-psa\/sla$/, replacement: path.resolve(__dirname, '../sla/src/index.ts') },
      { find: /^@alga-psa\/sla\/(.*)$/, replacement: path.resolve(__dirname, '../sla/src/$1') },
    ],
  },
});
