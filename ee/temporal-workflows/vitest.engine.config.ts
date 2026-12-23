import base from './vitest.no-docker.config';

// Each suite creates and tears down its own ephemeral Temporal test server.
// Activity stubs isolate workflow orchestration from application databases.
export default {
  ...base,
  test: {
    ...base.test,
    globalSetup: ['./src/test-utils/time-skipping-server.global-setup.ts'],
    setupFiles: ['./src/test-utils/time-skipping-server.setup.ts'],
    // LEVERAGE: pattern lane-membership-twice — scripts/lib/test-discovery.mjs (isAdditionalWorkspaceTest, temporal-engine) restates this list; keep both in sync.
    include: [
      'src/test-utils/time-skipping-server.test.ts',
      'src/__tests__/e2e/email-only.e2e.test.ts',
      'src/workflows/__tests__/production-index.engine.test.ts',
      'src/workflows/__tests__/email-definition.engine.test.ts',
      'src/test-utils/test-connection.test.ts',
      'src/workflows/__tests__/generic-job-workflow.engine.test.ts',
      'src/workflows/__tests__/tenant-product-upgrade-workflow.test.ts',
      'src/workflows/__tests__/trial-payment-reminder-workflow.test.ts',
      'src/workflows/__tests__/tenant-creation-appliance.test.ts',
      'src/workflows/__tests__/tenant-creation-portal-access.test.ts',
      'src/workflows/__tests__/tenant-creation-stripe-checkout-merge.test.ts',
      'src/workflows/__tests__/sla-ticket-workflow.test.ts',
      'src/workflows/__tests__/sla-ticket-workflow.integration.test.ts',
      'src/workflows/__tests__/managed-email-domain-workflow.test.ts',
      'src/workflows/__tests__/invoice-autopay-workflow.test.ts',
      'src/workflows/__tests__/autopay-reconcile-workflow.test.ts',
      'src/workflows/portal-domains/__tests__/registration.workflow.integration.test.ts',
    ],
    coverage: { provider: 'v8', enabled: false },
    fileParallelism: false,
    maxWorkers: 1,
  },
};
