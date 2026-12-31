import { defineConfig } from 'vitest/config';
import serverConfig from './vitest.config';

/** Explicit disposable-database lane; never recreates or mutates a developer database. */
export default defineConfig({
  ...serverConfig,
  test: {
    ...serverConfig.test,
    projects: undefined,
    include: ['src/lib/migrations/ampWorkspace.db.test.ts', 'src/lib/migrations/ampWorkspaceCommerce.db.test.ts', 'src/lib/migrations/ampWorkspaceContractPricing.db.test.ts',
      'src/lib/migrations/ampWorkspaceRecordDetails.db.test.ts', 'src/lib/migrations/ampWorkspaceContractTemplates.db.test.ts',
      'src/lib/migrations/ampWorkspaceMarketplacePricing.db.test.ts', 'src/lib/migrations/ampWorkspaceAuditLog.db.test.ts', 'src/lib/migrations/ampWorkspaceInvoicePdfs.db.test.ts',
      'src/lib/migrations/ampWorkspaceTaxProvider.db.test.ts'],
    setupFiles: [], globalSetup: [], coverage: { enabled: false },
    environment: 'node', fileParallelism: false, testTimeout: 120_000, hookTimeout: 120_000,
  },
});
