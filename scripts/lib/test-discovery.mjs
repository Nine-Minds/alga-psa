import { execFileSync } from 'node:child_process';
import { normalizeTestFile } from './test-execution-evidence.mjs';

// Include new, untracked tests during local development. Deleted tracked tests
// remain candidates until staged, so an accidental deletion cannot disappear
// from a local inventory without explanation.
export function repositoryTestFiles(root) {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  return [...new Set(files.split('\0').filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)))].sort();
}

// Citus-specific integration suites are owned and collected by the Citus lane.
// They remain mandatory repository candidates, but must not be attributed to
// PostgreSQL integration shards that exclude them in Vitest configuration.
export function isCitusOwnedIntegrationTest(file) {
  return /^(server\/src\/test\/integration|ee\/temporal-workflows\/src\/__tests__\/integration)\/.*\.citus\.integration\.test\.[cm]?[jt]sx?$/.test(file);
}

export function isPostgresIntegrationTest(file) {
  return !isCitusOwnedIntegrationTest(file);
}

// These tests are excluded from the DB-less unit job. Server unit-directory
// DB tests need the same positive assignment as colocated package DB tests.
// Explicit .db suites use this lane even under the integration directory.
export function isWorkspaceDbTest(file) {
  if (/^server\/src\/(app|components|lib|services)\//.test(file)) {
    return /\.(db|integration)\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (/^server\/migrations\/__tests__\//.test(file)) {
    return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  return /^(packages|shared|ee\/packages|ee\/server\/src\/__tests__\/unit|server\/src\/test\/(unit|integration|contract)|services\/workflow-worker\/src)\//.test(file)
    && /\.db\.test\.[cm]?[jt]sx?$/.test(file);
}

// Directory-based integration selection must not claim suites whose explicit
// DB contract belongs to the workspace runner (including its schema setup).
export const integrationTestDirectories = [
  'server/src/test/integration',
  'ee/temporal-workflows/src/__tests__/integration',
  'ee/tests/integration',
];

export function isIntegrationTest(file) {
  return integrationTestDirectories.some(dir => file.startsWith(`${dir}/`)) && !isWorkspaceDbTest(file);
}

export function isNodeToolingTest(file) {
  return /^(scripts\/tests|tools\/i18n\/tests|tools\/workflow-harness\/tests|tools\/ui-sweep\/tests|tools\/microsoft-graph|tools\/mutation|e2e-tests\/harness|test-harness\/graph-emulator|eslint-plugin-custom-rules)\//.test(file)
    && /\.(test|spec)\.[cm]?js$/.test(file);
}

export function isApplianceNodeTest(file) {
  return /^ee\/appliance\//.test(file)
    && /\.(test|spec)\.[cm]?js$/.test(file)
    && !/(^|\/)(node_modules|dist|overlay)\//.test(file);
}

// These roots are not covered by the server unit command or package-local
// Nx test targets. Keep runtime requirements explicit during reconciliation.
export function isAdditionalWorkspaceTest(file, lane) {
  // LEVERAGE: pattern lane-membership-twice — temporal-database membership is also listed in ee/temporal-workflows/vitest.database.config.ts; a new test must be added to both.
  if (lane === 'temporal-database' && /^ee\/temporal-workflows\/src\/schedules\/__tests__\/(retireLegacyMaintenanceTrackers|setupSchedules\.retirement)\.db\.test\.ts$/.test(file)) return true;
  if (lane === 'temporal-database') return file === 'ee/temporal-workflows/src/__tests__/e2e/tenant-creation-workflow.e2e.test.ts' || file === 'ee/temporal-workflows/src/db/__tests__/database-connection.integration.test.ts' || file === 'ee/temporal-workflows/src/activities/__tests__/user-activities-simple.test.ts' || file === 'ee/temporal-workflows/src/activities/__tests__/tenant-activities.test.ts' || file === 'ee/temporal-workflows/src/activities/__tests__/managedSeatRoleTenantDeletion.integration.test.ts' || file === 'ee/temporal-workflows/src/activities/__tests__/stripeCustomerTenantDeletion.integration.test.ts' || file === 'ee/temporal-workflows/src/activities/__tests__/applianceLicenseDelivery.db.test.ts' || file === 'ee/temporal-workflows/src/activities/__tests__/softwareInventoryTenantLifecycle.integration.test.ts' || /^ee\/temporal-workflows\/src\/db\/__tests__\/(product-upgrade-operations|tenant-setup-idempotency)\.integration\.test\.ts$/.test(file);
  // LEVERAGE: pattern lane-membership-twice — temporal-engine membership is also listed in ee/temporal-workflows/vitest.engine.config.ts; a new test must be added to both.
  if (lane === 'temporal-engine') {
    if (file === 'ee/temporal-workflows/src/__tests__/e2e/email-only.e2e.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/workflows/__tests__/production-index.engine.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/workflows/__tests__/email-definition.engine.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/test-utils/test-connection.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/test-utils/time-skipping-server.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/workflows/__tests__/generic-job-workflow.engine.test.ts') return true;
    return file === 'ee/temporal-workflows/src/workflows/__tests__/sla-ticket-workflow.integration.test.ts'
      || file === 'ee/temporal-workflows/src/workflows/portal-domains/__tests__/registration.workflow.integration.test.ts'
      || /^ee\/temporal-workflows\/src\/workflows\/__tests__\/(tenant-product-upgrade-workflow|trial-payment-reminder-workflow|tenant-creation-appliance|tenant-creation-portal-access|tenant-creation-stripe-checkout-merge|sla-ticket-workflow|managed-email-domain-workflow|invoice-autopay-workflow|autopay-reconcile-workflow)\.test\.ts$/.test(file);
  }
  if (lane === 'temporal-readiness') {
    if ([
      'ee/temporal-workflows/src/__tests__/marketing-worker-registration.test.ts',
      'ee/temporal-workflows/src/__tests__/worker-registration.test.ts',
      'ee/temporal-workflows/src/__tests__/quote-terms-formatting-source-mapping.contract.test.ts',
      'ee/temporal-workflows/src/__tests__/db-subpath-source-mapping.contract.test.ts',
      'ee/temporal-workflows/src/activities/__tests__/portalDomainActivitiesTenantScoped.contract.test.ts',
      'ee/temporal-workflows/src/activities/__tests__/slaActivitiesTenantScoped.contract.test.ts',
      'ee/temporal-workflows/src/activities/__tests__/worker-email-resolution.test.ts',
      'ee/temporal-workflows/src/workflows/__tests__/kb-article-import-wiring.contract.test.ts',
      'ee/temporal-workflows/src/workflows/__tests__/tenant-creation-product-bootstrap.contract.test.ts',
      'ee/temporal-workflows/src/workflows/__tests__/tenant-email-ingestion-workflow.contract.test.ts',
      'ee/temporal-workflows/src/workflows/__tests__/tenant-suspension-workflow.contract.test.ts',
    ].includes(file)) return true;
    if (file === 'ee/temporal-workflows/src/db/__tests__/product-upgrade-role-grants.contract.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/temporal-worker-shared-tenant-secrets.helm.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/workflow-worker-email.helm.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/temporal-worker-direct-database.helm.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/worker-queue-ownership.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/worker-health.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/worker.scheduleStartup.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/worker.capabilityBoot.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/__tests__/worker.billingCatalogLoader.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/workflows/__tests__/tenant-deletion-workflow.behavior.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/tenant-deletion-external-links.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/tenant-deletion-answer-mappings.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/tenant-deletion-prepaid-block-order.test.ts') return true;
    if (/^ee\/temporal-workflows\/src\/activities\/__tests__\/(algapayAdjustment|defaultTaxRate|workSchedule|teamsObservability|coManaged|servicePrincipals|stripeCustomer)TenantDeletionOrder\.test\.ts$/.test(file)) return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/coManagedTenantDeletion.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/email-activities.temporal.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/quote-acceptance-finalization-forwarding.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/checkout-acceptance-receipt-forwarding.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/tenant-export-invoice-pdfs.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/maintenance-fanout-activities.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/activities/__tests__/portal-domain-reconcile.integration.test.ts') return true;
    if (file === 'ee/temporal-workflows/src/scripts/__tests__/upgrade-tenant-product.test.ts') return true;
    if (/^ee\/temporal-workflows\/src\/activities\/__tests__\/threecx-call-control-(events|host|session)\.test\.ts$/.test(file)) return true;
    if (file === 'ee/temporal-workflows/src/workflows/__tests__/threecx-call-control-workflow.test.ts') return true;
    return /^ee\/temporal-workflows\/src\/config\/__tests__\/.*\.test\.ts$/.test(file)
      || file === 'ee/temporal-workflows/src/workflows/__tests__/generic-job-workflow.temporal.test.ts'
      || /^ee\/temporal-workflows\/src\/workflows\/__tests__\/workflow-runtime-v2-(interpreter|run-workflow|simulator-contract)\.test\.ts$/.test(file)
      || /^ee\/temporal-workflows\/src\/workflows\/__tests__\/(marketing-fanout-workflow|ninjaone-token-refresh-workflow|entra-directory-sync-workflows)\.test\.ts$/.test(file)
      || (/^ee\/temporal-workflows\/src\/schedules\/__tests__\/.*\.test\.ts$/.test(file) && !/\.(db|live)\.test\.ts$/.test(file))
      || file === 'ee/temporal-workflows/src/db/__tests__/tenant-operations.email-settings.test.ts'
      || file === 'ee/temporal-workflows/src/db/__tests__/product-bootstrap-resolver.test.ts'
      || file === 'ee/temporal-workflows/src/db/__tests__/permission-catalog-packaging.test.ts'
      || file === 'ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts'
      || /^ee\/temporal-workflows\/src\/activities\/__tests__\/(portal-domain-activities(?:\.git)?|portal-domain-nextauth-url|portal-domain-redirect-uri-gate)\.test\.ts$/.test(file)
      || /^ee\/temporal-workflows\/src\/activities\/__tests__\/(workflow-runtime-v2-activities|autopay-activities|appliance-check-in-activities|appliance-license-redeem-activities|sla-activities|marketing-activities|tenant-suspension-activities|tenant-email-ingestion-activities|product-upgrade-activities|product-upgrade-co-managed-activity|appliance-console-stripe-seat-change|trial-payment-reminder-activities|trial-payment-reminder-email|comment-recovery-forwarding|migration-apply-forwarding|customer-tracking-activities|entra-sync-mapping-guard|entra-sync-record-tenant-result|email-activities-portal-status|portal-user-operations|email-activities-simple|email-activities-standalone|gmail-adapter-secret-log-hygiene|microsoft-email-filesystem-secret-provider|appliance-license-cadence|stripe-customer-stamp)\.test\.ts$/.test(file);
  }
  if (lane === 'api-e2e') {
    return (/^server\/src\/test\/e2e\/api\//.test(file)
      && /\.e2e\.test\.ts$/.test(file))
      || file === 'server/src/test/e2e/serverRenderedLocale.e2e.test.ts'
      || file === 'server/src/test/e2e/utils/utilities.test.ts';
  }
  if (lane === 'nx-tooling') {
    return /^tools\/nx-tests\//.test(file) && /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (lane === 'ui-kit-showcase') {
    return /^ee\/extensions\/samples\/ui-kit-showcase\/test\//.test(file)
      && /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (lane === 'enterprise-integration') {
    return /^ee\/server\/src\/__tests__\/integration\//.test(file)
      && /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
      && !/\.playwright\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (lane === 'ai-gateway') {
    return /^services\/ai-gateway\/src\/test\//.test(file)
      && /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (lane === 'enterprise-unit') {
    return (/^ee\/server\/src\/(__tests__\/(unit|services)|components)\//.test(file)
      || /^ee\/packages\//.test(file))
      && /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
      && !/(^|\/)(node_modules|dist)\//.test(file)
      && !/\.(integration|db|playwright)\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (lane === 'server-colocated') {
    return (/^server\/src\/(app|components|lib|services)\//.test(file)
      || /^server\/src\/test\/[^/]+$/.test(file))
      && /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
      && !/(^|\/)(node_modules|dist)\//.test(file)
      && !/\.(integration|db|playwright)\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  }
  if (!/^(services\/(email-service|workflow-worker)|sdk|ee\/server\/(src\/lib|scripts)|scripts\/dev)\//.test(file)
    || !/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
    || /(^|\/)(node_modules|dist)\//.test(file)) return false;
  const runtime = /\.integration\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  if (lane === 'workspace-runtime') return runtime;
  if (lane === 'workspace-unit') return !runtime && !/\.(db|playwright)\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
  throw new Error(`Unknown workspace lane: ${lane}`);
}

// Collections come from the runners, not from a second interpretation of
// their include/exclude globs. Inventory proves discoverability only; execution
// evidence is separately required before a suite can satisfy readiness.
export function reconcileDiscovery({ root, candidates, collections, exclusions = [], delegations = [], today = new Date().toISOString().slice(0, 10) }) {
  const failures = [];
  const normalize = (file) => normalizeTestFile(file, root);
  const files = candidates.map(normalize);
  const candidateSet = new Set(files);
  if (!files.length) failures.push('Mandatory test inventory is empty');
  if (candidateSet.size !== files.length) failures.push('Duplicate candidate identities');
  if (!collections.length) failures.push('No runner collections supplied');
  const runners = new Set();
  const collectedBy = new Map();
  for (const collection of collections) {
    const { runner, files: collected } = collection;
    if (!runner || runners.has(runner)) failures.push(`Missing or duplicate runner identity: ${runner}`);
    runners.add(runner);
    if (collection.status !== 'passed') failures.push(`Runner collection failed: ${runner}`);
    if (!Array.isArray(collected) || !collected.length) {
      failures.push(`Empty mandatory collection: ${runner}`);
      continue;
    }
    const seen = new Set();
    for (const entry of collected) {
      const file = normalize(typeof entry === 'string' ? entry : entry.file);
      if (seen.has(file)) failures.push(`Duplicate collected identity: ${runner}: ${file}`);
      seen.add(file);
      if (!candidateSet.has(file)) failures.push(`Collected test outside candidate inventory: ${runner}: ${file}`);
      if (!collectedBy.has(file)) collectedBy.set(file, []);
      collectedBy.get(file).push(runner);
    }
  }
  const delegatedBy = new Map();
  for (const delegation of delegations) {
    const file = normalize(delegation.file);
    const parent = normalize(delegation.parent);
    if (!candidateSet.has(file)) failures.push(`Stale delegated test worker (not a candidate): ${file}`);
    if (!candidateSet.has(parent)) failures.push(`Delegated test parent is not a candidate: ${parent}`);
    if (!delegation.reason?.trim()) failures.push(`Delegated test worker requires a reason: ${file}`);
    if (delegatedBy.has(file)) failures.push(`Duplicate delegated test worker: ${file}`);
    else delegatedBy.set(file, parent);
    if (collectedBy.has(file)) {
      failures.push(`Delegated test worker is also directly collected: ${file}`);
      continue;
    }
    const parentRunners = collectedBy.get(parent);
    if (!parentRunners?.length) {
      failures.push(`No runner collects delegated test parent: ${parent}`);
      continue;
    }
    collectedBy.set(file, [...parentRunners]);
  }
  const excluded = new Map();
  for (const exclusion of exclusions) {
    const file = normalize(exclusion.file);
    if (excluded.has(file)) failures.push(`Duplicate exclusion: ${file}`);
    if (!candidateSet.has(file)) failures.push(`Stale exclusion (test moved or removed): ${file}`);
    if (collectedBy.has(file)) failures.push(`Remove exclusion for collected test: ${file}`);
    if (!exclusion.owner?.trim() || !exclusion.reason?.trim() || !exclusion.issue?.trim()) {
      failures.push(`Exclusion requires owner, reason and tracking issue: ${file}`);
    }
    const date = exclusion.expires;
    const parsed = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!parsed || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date <= today) {
      failures.push(`Expired or invalid exclusion: ${file}`);
    }
    excluded.set(file, exclusion);
  }
  const unmatched = files.filter((file) => !collectedBy.has(file) && !excluded.has(file));
  for (const file of unmatched) failures.push(`No runner collects test: ${file}`);
  return {
    schemaVersion: 1, status: failures.length ? 'failed' : 'passed',
    candidates: files, unmatched,
    tests: files.map((file) => ({
      file,
      runners: collectedBy.get(file) ?? [],
      exclusion: excluded.get(file) ?? null,
      ...(delegatedBy.has(file) ? { delegatedBy: delegatedBy.get(file) } : {}),
    })),
    failures,
  };
}
