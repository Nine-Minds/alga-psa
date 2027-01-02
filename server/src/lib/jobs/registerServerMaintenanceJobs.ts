import {
  cleanupAmpStaging,
  cleanupMigrationSources,
  cleanupOrphanedMigrationUploads,
} from '../migrations/cleanupAmpStaging';
import { reclaimAbandonedPreparations } from '../migrations/migrationRunnerRecovery';
import logger from '@alga-psa/core/logger';
import { expireTenantExports } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { createTenantKnex } from '@alga-psa/db';
import { recoverFileUploads } from '@alga-psa/storage/fileUploadTransaction';
import { expireUploadSessions } from '@alga-psa/documents/lib/documentUploadSessions';
import { maintainRecordsImports } from '@alga-psa/jobs/lib/migrations/recordsImport/maintenance';
import { registerTaxProviderCalculateHandler } from '@alga-psa/billing/lib/tax-provider/registerCalculateHandler';
import { registerTaxProviderCommitHandler } from '@alga-psa/billing/lib/tax-provider/registerCommitHandler';
import { registerTaxProviderRefundHandler } from '@alga-psa/billing/lib/tax-provider/registerRefundHandler';
import { registerTaxProviderVoidHandler } from '@alga-psa/billing/lib/tax-provider/registerVoidHandler';
import { registerTaxProviderReopenHandler } from '@alga-psa/billing/lib/tax-provider/registerReopenHandler';
import { tenantsWithDueTaxProviderOperations } from '@alga-psa/billing/lib/tax-provider/operationWorker';
import { registerMaintenanceJob } from '@alga-psa/jobs/fanout';
import type { TenantSelector } from '@alga-psa/jobs/fanout';
import { cleanupAiSessionKeysHandler } from './handlers/cleanupAiSessionKeysHandler';
import { lowStockNotificationHandler } from './handlers/lowStockNotificationHandler';
import { opportunityDisciplineHandler } from './handlers/opportunityDisciplineHandler';
import { opportunityGeneratorsHandler } from './handlers/opportunityGeneratorsHandler';
import { opportunityWeeklyDigestHandler } from './handlers/opportunityWeeklyDigestHandler';
import { projectDateReadinessHandler } from './handlers/projectDateReadinessHandler';
import { accountingSyncCycleHandler } from './handlers/accountingSyncCycleHandler';
import { taxProviderOperationsHandler } from './handlers/taxProviderOperationsHandler';
import { serviceRequestRecoveryHandler } from './handlers/serviceRequestRecoveryHandler';
import { tenantsWithRecoverableServiceRequests } from '../service-requests/submissionRecovery';
import { getAdminConnection } from '@alga-psa/db/admin';
import { huduAutoSyncHandler } from './handlers/huduAutoSyncHandler';
import { reconcileScheduledCommentPublications } from './handlers/publishScheduledCommentHandler';
import { createClientContractLineCyclesForAllTenants, createNextTimePeriodForTenant } from './tenantPeriodMaintenance';
import { generateRecurringTicketsHandler, tenantsWithActiveRecurringTickets } from './handlers/generateRecurringTicketsHandler';
import { reportScheduleDispatchHandler, tenantsWithActiveReportSchedules } from './handlers/reportScheduleDispatchHandler';
import { wireJobCapabilityFilter } from './capabilityJobFilter';
import { defineCoManagedSlaObservationJob } from './handlers/coManagedSlaObservationJob';
import { initializeJobRunner } from './initializeJobRunner';
import { registerCoManagedUploadCleanup } from './handlers/coManagedUploadCleanupHandler';
import { SERVER_MAINTENANCE_JOBS } from './serverMaintenanceJobNames';
import { defineScheduleReminderScanJob } from './handlers/scheduleReminderScanJob';
import { runBoardUnassignedEscalationSweep } from '../notifications/boardUnassignedEscalationSweep';
import { fulfillAlgaPayAdjustmentCredit, tenantsWithAlgaPayAdjustmentCredit } from './handlers/algapayAdjustmentCreditHandler';
import { algapaySyncHandler, tenantsWithAlgaPaySyncWork } from './handlers/algapaySyncHandler';
import { marketplaceRenewalWindowScanHandler } from './handlers/marketplaceRenewalWindowScanHandler';

// The Temporal worker's maintenance-fanout:<jobName> schedules name these jobs
// (packages/types/src/constants/maintenanceFanoutSchedules.ts). They are
// registered here rather than in @alga-psa/jobs because their handlers need the
// server's domain graph.

// The Hudu connection table is EE-only and must not be named in CE code (NFR7); the
// @enterprise alias resolves to a stub that selects no tenants in CE builds.
const tenantsWithHuduAutoSync: TenantSelector = async (db) => {
  const mod = await import('@enterprise/lib/integrations/hudu/tenantSync');
  return typeof mod.listHuduAutoSyncTenants === 'function' ? mod.listHuduAutoSyncTenants(db) : [];
};

// Marketplace renewal-window tables are EE-only; the @enterprise alias resolves
// to an inert stub returning [] in CE builds.
const tenantsWithMarketplaceRenewalRules: TenantSelector = async (db) => {
  const mod = await import('@enterprise/lib/integrations/marketplace');
  return typeof mod.listMarketplaceRenewalScanTenants === 'function'
    ? mod.listMarketplaceRenewalScanTenants(db)
    : [];
};

// Held conversation replies are EE-only; the @enterprise alias resolves to a stub that selects no tenants.
const heldReplySourceCleanup = () => import('@enterprise/lib/conversations/heldReplySourceCleanup');

/** Tenants with at least one enabled board notification rule that has an unassigned escalation threshold. */
export const tenantsWithBoardUnassignedEscalationRules: TenantSelector = (db) => db
  .unscoped<{ tenant: string; is_enabled: boolean; unassigned_escalation_minutes: number | null }>(
    'board_notification_rules',
    'maintenance fanout narrows board unassigned escalation sweep to tenants with an enabled escalation rule',
  )
  .where({ is_enabled: true })
  .whereNotNull('unassigned_escalation_minutes')
  .distinct('tenant');

// Loaded on use to keep the conversation engine out of the registry's import graph.
const conversationFileCleanup = () => import('./handlers/conversationFileCleanupHandler');

// Loaded on use, like the handler, to keep the webhook model out of the registry's import graph.
const webhookSubscriptionCleanup = () => import('./handlers/cleanupExpiredWebhookSubscriptionsHandler');

// Loaded on use to keep the email/notification delivery graph out of the registry's import graph.
const algapayAdjustmentNoticeHandler = () => import('./handlers/algapayAdjustmentNoticeHandler');

let registered = false;

export function registerServerMaintenanceJobs(): void {
  if (registered) {
    return;
  }

  // Descriptor-declared jobs (capability-gated; idempotent) resolve in the same registry as the maintenance map.
  wireJobCapabilityFilter();
  defineCoManagedSlaObservationJob();
  defineScheduleReminderScanJob();

  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.recoverFileUploads, {
    scope: 'tenant',
    // Storage recovery and retention are housekeeping, including isolated imports awaiting review.
    includeSuspended: true,
    run: async tenant => {
      const { knex } = await createTenantKnex(tenant);
      await recoverFileUploads(knex, tenant);
      await cleanupAmpStaging(knex, tenant);
      await cleanupMigrationSources(knex, tenant);
      // Uploaded sources that never became a job: the dialog commits the bytes
      // before it asks for one, so a refusal there leaves them referenced by
      // nothing (FR14).
      await cleanupOrphanedMigrationUploads(knex, tenant);
      // A conversion whose host was killed mid-flight recorded no reason, and
      // nothing re-delivers it: without this the job stays `converting` and the
      // screens poll it forever (FR13).
      await reclaimAbandonedPreparations(knex, tenant);
      await maintainRecordsImports(knex, tenant);
    },
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.expireDocumentUploadSessions, {
    scope: 'tenant',
    run: async tenant => {
      const { knex } = await createTenantKnex(tenant);
      await expireUploadSessions(knex, tenant);
    },
  });
  // Every tenant, not capability-gated: switching ticket conversations off must not strand files.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.conversationFileCleanup, {
    scope: 'tenant',
    includeSuspended: true,
    run: async tenant => (await conversationFileCleanup()).conversationFileCleanupHandler(tenant),
  });
  // Retention of a held mail body: suspension, a downgrade or the kill switch must not extend it.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.heldReplySourceCleanup, {
    scope: 'tenant',
    includeSuspended: true,
    run: async tenant => {
      const { knex } = await createTenantKnex(tenant);
      await (await heldReplySourceCleanup()).purgeHeldReplySources(knex, tenant);
    },
    tenants: async (db) => (await heldReplySourceCleanup()).tenantsWithHeldReplySources(db),
  });
  // Sweeps every tenant in one statement; returns immediately outside Enterprise.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.cleanupAiSessionKeys, {
    scope: 'system',
    run: () => cleanupAiSessionKeysHandler(),
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.lowStockNotification, {
    scope: 'tenant',
    run: (tenantId) => lowStockNotificationHandler({ tenantId }),
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.opportunityDiscipline, {
    scope: 'tenant',
    run: (tenantId) => opportunityDisciplineHandler({ tenantId }),
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.opportunityGenerators, {
    scope: 'tenant',
    run: (tenantId) => opportunityGeneratorsHandler({ tenantId }),
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.opportunityWeeklyDigest, {
    scope: 'tenant',
    run: (tenantId) => opportunityWeeklyDigestHandler({ tenantId }),
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.projectDateReadiness, {
    scope: 'tenant',
    run: (tenantId) => projectDateReadinessHandler({ tenantId }),
  });
  // Credential reads hit the secret store per tenant, so keep the fan-out narrow.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.accountingSyncCycle, {
    scope: 'tenant',
    run: (tenantId) => accountingSyncCycleHandler({ tenantId }),
    concurrency: 5,
  });
  // What performs each queued operation type is registered here, where the job runs.
  registerTaxProviderCalculateHandler();
  registerTaxProviderCommitHandler();
  registerTaxProviderRefundHandler();
  registerTaxProviderVoidHandler();
  registerTaxProviderReopenHandler();
  // Narrow to tenants with queued work: the job runs every minute, and without a provider there is none.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.taxProviderOperations, {
    scope: 'tenant',
    run: (tenantId) => taxProviderOperationsHandler({ tenantId }),
    tenants: (db) => tenantsWithDueTaxProviderOperations(db),
    concurrency: 5,
  });
  // Narrow to tenants with an abandoned request: the job runs every minute and there is rarely one.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.serviceRequestRecovery, {
    scope: 'tenant',
    run: (tenantId) => serviceRequestRecoveryHandler({ tenantId }),
    tenants: async (db) => tenantsWithRecoverableServiceRequests(db, await getAdminConnection()),
    concurrency: 3,
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.huduAutoSync, {
    scope: 'tenant',
    run: (tenantId) => huduAutoSyncHandler({ tenantId }),
    tenants: tenantsWithHuduAutoSync,
    concurrency: 3,
  });
  // Cross-tenant already: without a tenant it scans every tenant's scheduled
  // comments. rearm=false only re-arms comments that lost their one-shot job.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.recoverCommentPublications, {
    scope: 'system',
    run: () => reconcileScheduledCommentPublications(false),
  });
  // Export artifacts are a copy of the whole book of business: they stop being
  // downloadable, and stop existing in storage, once the retention window ends.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.tenantExportRetention, {
    scope: 'tenant',
    includeSuspended: true,
    run: async tenant => {
      const { knex } = await createTenantKnex(tenant);
      await expireTenantExports(knex, tenant);
    },
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.createNextTimePeriods, {
    scope: 'tenant',
    run: (tenantId) => createNextTimePeriodForTenant(tenantId),
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.createClientContractLineCycles, {
    scope: 'system',
    run: () => createClientContractLineCyclesForAllTenants(),
  });
  // Narrow to tenants with an active definition: most tenants have none, and the sweep runs every 15 minutes.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.generateRecurringTickets, {
    scope: 'tenant',
    run: (tenantId) => generateRecurringTicketsHandler({ tenantId }),
    tenants: tenantsWithActiveRecurringTickets,
    concurrency: 5,
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.reportScheduleDispatch, {
    scope: 'tenant',
    run: (tenantId) => reportScheduleDispatchHandler({ tenantId }),
    tenants: tenantsWithActiveReportSchedules,
    concurrency: 5,
  });
  // Narrow to tenants with an enabled unassigned escalation rule: most tenants have none, and the sweep runs every 5 minutes.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.boardUnassignedEscalationSweep, {
    scope: 'tenant',
    run: (tenantId) => runBoardUnassignedEscalationSweep({ tenantId }),
    tenants: tenantsWithBoardUnassignedEscalationRules,
    concurrency: 5,
  });
  // Shared CE + EE AlgaPay sync and credit recovery.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.algapaySync, {
    scope: 'tenant',
    run: (tenantId) => algapaySyncHandler({ tenantId }),
    tenants: tenantsWithAlgaPaySyncWork,
    concurrency: 3,
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.algapayAdjustmentCredit, {
    scope: 'tenant',
    run: fulfillAlgaPayAdjustmentCredit,
    tenants: tenantsWithAlgaPayAdjustmentCredit,
    concurrency: 3,
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.algapayAdjustmentNotices, {
    scope: 'tenant',
    run: async (tenantId) => (await algapayAdjustmentNoticeHandler()).deliverAlgaPayAdjustmentNotices(tenantId),
    tenants: async (db) => (await algapayAdjustmentNoticeHandler()).tenantsWithAlgaPayAdjustmentNotices(db),
    concurrency: 3,
  });
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.cleanupExpiredWebhookSubscriptions, {
    scope: 'tenant',
    includeSuspended: true,
    run: async (tenantId) => (await webhookSubscriptionCleanup()).cleanupExpiredWebhookSubscriptionsHandler({ tenantId }),
    tenants: async (db) => (await webhookSubscriptionCleanup()).tenantsWithWebhookSubscriptions(db),
  });
  // Marketplace subscription renewal-window scan (EE-only; inert no-op in CE).
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.marketplaceRenewalWindowScan, {
    scope: 'tenant',
    run: (tenantId) => marketplaceRenewalWindowScanHandler({ tenantId }),
    tenants: tenantsWithMarketplaceRenewalRules,
    concurrency: 3,
  });
  // Converges per-integration RMM polling schedules with rmm_integrations, then
  // the Salesbuildr sync schedules. Each keeps its own failure: neither stops
  // the other, and an RMM failure is still reported as this job's failure.
  registerMaintenanceJob(SERVER_MAINTENANCE_JOBS.rmmPollingReconcile, {
    scope: 'system',
    run: async () => {
      const runner = await initializeJobRunner();
      try {
        const { reconcileRmmPollingSchedules } = await import('@alga-psa/jobs/handlers/rmmAlertPollingHandlers');
        return await reconcileRmmPollingSchedules(runner);
      } finally {
        try {
          const { reconcileSalesbuildrSchedules } = await import('@enterprise/lib/integrations/salesbuildr/schedule');
          await reconcileSalesbuildrSchedules(runner);
        } catch (error) {
          logger.error('[SalesbuildrScheduleReconciler] pass failed', error);
        }
      }
    },
  });

  // Co-managed upload cleanup: descriptor + schedule + capability filter (gated on `co-managed`).
  registerCoManagedUploadCleanup();

  registered = true;
}
