import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    // Required database suites execute in the workspace DB lane.
    exclude: ['**/node_modules/**', '**/*.db.test.?(c|m)[jt]s?(x)'],
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    passWithNoTests: true,
    testTimeout: 10000,
  },
  resolve: {
    alias: [
      // Resolve @alga-psa/core from source. Without this the specifier falls
      // through to the package's exports map, which points at core/dist/*.js —
      // absent in CI, where the unit-test job never builds it. Matches the
      // alias scheduling and billing already use.
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../core/src/index.ts') },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: path.resolve(__dirname, '../core/src/lib/$1') },
      // The client-scope narrowing reads the authorization kernel and the tenant table manifest from source,
      // for the same reason: their exports maps point at dist/.
      { find: /^@alga-psa\/authorization\/kernel$/, replacement: path.resolve(__dirname, '../authorization/src/kernel/index.ts') },
      { find: /^@alga-psa\/authorization\/(.*)$/, replacement: path.resolve(__dirname, '../authorization/src/$1') },
      { find: /^@alga-psa\/db$/, replacement: path.resolve(__dirname, '../db/src/index.ts') },
      { find: /^@alga-psa\/db\/(.*)$/, replacement: path.resolve(__dirname, '../db/src/lib/$1') },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      { find: /^@shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      // The client service summary composes the SLA and survey packages; both
      // export maps point at dist/, which this lane never builds.
      { find: /^@alga-psa\/sla\/(.*)$/, replacement: path.resolve(__dirname, '../sla/src/$1') },
      { find: /^@alga-psa\/surveys\/(.*)$/, replacement: path.resolve(__dirname, '../surveys/src/$1') },
      { find: /^@alga-psa\/licensing$/, replacement: path.resolve(__dirname, '../licensing/src/index.ts') },
      { find: /^@alga-psa\/types$/, replacement: path.resolve(__dirname, '../types/src/index.ts') },
      // Same reason for the UI lib helpers the action error shapes come from:
      // their exports map points at ui/dist, which this lane never builds.
      { find: /^@alga-psa\/ui\/lib\/(.*)$/, replacement: path.resolve(__dirname, '../ui/src/lib/$1') },
    ],
  },
});
