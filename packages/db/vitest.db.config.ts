import { defineConfig } from 'vitest/config';
import base from './vitest.config';

// DB lane: only *.db.test.* suites, against the migrated database named by TEST_DB_NAME.
// (mergeConfig would concatenate the base include/exclude arrays, so override explicitly.)
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['src/**/*.db.test.{ts,tsx}'],
    exclude: ['**/node_modules/**'],
    testTimeout: 60000,
  },
});
