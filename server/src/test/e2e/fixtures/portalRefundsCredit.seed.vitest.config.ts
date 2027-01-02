/**
 * Runs `portalRefundsCredit.seed.ts` for the T033 Playwright test. The seed
 * calls the billing domain functions, which Playwright's loader cannot import;
 * the server's Vitest resolution can. The `.seed.ts` name keeps it out of every
 * test lane.
 */
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import base from '../../../../vitest.config';

const serverRoot = path.resolve(__dirname, '../../../..');

export default defineConfig({
  ...base,
  root: serverRoot,
  test: {
    ...base.test,
    projects: undefined,
    globalSetup: [],
    include: ['src/test/e2e/fixtures/portalRefundsCredit.seed.ts'],
    exclude: ['**/node_modules/**'],
    silent: false,
  },
});
