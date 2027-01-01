import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    exclude: [...configDefaults.exclude, '**/*.db.test.ts'],
    passWithNoTests: true,
    testTimeout: 10000,
  },
  resolve: {
    alias: [
      { find: '@alga-psa/telephony/services/incomingCallPayload', replacement: path.resolve(__dirname, '../telephony/src/services/incomingCallPayload.ts') },
      // The hour-block handler suites in tests/ import workspace packages whose
      // exports maps point at dist builds that this package's test runs do not
      // produce; resolve them to source like the other package vitest configs.
      { find: /^@alga-psa\/analytics$/, replacement: path.resolve(__dirname, '../analytics/src/index.ts') },
      { find: /^@alga-psa\/billing$/, replacement: path.resolve(__dirname, '../billing/src/index.ts') },
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: path.resolve(__dirname, '../billing/src/$1') },
      { find: /^@alga-psa\/core$/, replacement: path.resolve(__dirname, '../core/src/index.ts') },
      { find: /^@alga-psa\/core\/globalSlot$/, replacement: path.resolve(__dirname, '../core/src/lib/globalSlot.ts') },
      { find: /^@alga-psa\/db$/, replacement: path.resolve(__dirname, '../db/src/index.ts') },
      { find: /^@alga-psa\/types$/, replacement: path.resolve(__dirname, '../types/src/index.ts') },
      { find: /^@alga-psa\/event-bus$/, replacement: path.resolve(__dirname, '../event-bus/src/index.ts') },
      { find: /^@alga-psa\/event-bus\/publishers$/, replacement: path.resolve(__dirname, '../event-bus/src/publishers/index.ts') },
      { find: /^@alga-psa\/event-bus\/workflow\/dateDomainEvents$/, replacement: path.resolve(__dirname, '../event-bus/src/workflow/dateDomainEvents.ts') },
      { find: /^@alga-psa\/notifications\/(.*)$/, replacement: path.resolve(__dirname, '../notifications/src/$1') },
      { find: /^@alga-psa\/tickets\/(.*)$/, replacement: path.resolve(__dirname, '../tickets/src/$1') },
      { find: /^@alga-psa\/shared$/, replacement: path.resolve(__dirname, '../../shared') },
      { find: /^@alga-psa\/shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      { find: /^@shared\/(.*)$/, replacement: path.resolve(__dirname, '../../shared/$1') },
      { find: /^@alga-psa\/workflow-streams$/, replacement: path.resolve(__dirname, '../workflow-streams/src/index.ts') },
      // The storage package publishes its subpaths through dist; the migration
      // suites import StorageService by subpath, so resolve it to source too.
      { find: /^@alga-psa\/storage\/(.*)$/, replacement: path.resolve(__dirname, '../storage/src/$1') },
    ],
  },
});
