import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import type { TenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import { CONTRACT_CADENCE_REPLENISHMENT_JOB_NAME } from '@alga-psa/types';
import { getJobCapabilityFilter, getJobDescriptor, listJobDescriptorNames, setNativeJobProbe } from './jobDescriptors';
import type { JobDescriptor } from './jobDescriptors';
import { replenishContractCadenceServicePeriodsSweep } from '@alga-psa/billing/actions/contractCadenceServicePeriodMaterialization';

// Sibling handlers live in this same package; imported relatively so the
// wildcard './handlers/*' export-map entry is not self-referenced (which would
// otherwise require a rootDir to disambiguate the type build). Consumers
// outside the package use '@alga-psa/jobs/handlers/<name>'.
import { expiredCreditsHandler } from './handlers/expiredCreditsHandler';
import { expiringCreditsNotificationHandler } from './handlers/expiringCreditsNotificationHandler';
import {
  PREPAID_BALANCE_ALERT_SCAN_JOB,
  prepaidBalanceAlertScanHandler,
} from './handlers/prepaidBalanceAlertScanHandler';
import { expiredHourBlocksHandler } from './handlers/expiredHourBlocksHandler';
import { expiringHourBlocksNotificationHandler } from './handlers/expiringHourBlocksNotificationHandler';
import { handleReconcileBucketUsage } from './handlers/reconcileBucketUsageHandler';
import { handleReconcileHourBlockAllocations } from './handlers/reconcileHourBlockAllocationsHandler';
import { processRenewalQueueHandler } from './handlers/processRenewalQueueHandler';
import { createDateTriggerScanHandler, type DateWorkflowLauncher } from './handlers/dateTriggerScanHandler';
import { autoCloseTicketsHandler } from './handlers/autoCloseTicketsHandler';
import { SEARCH_RECONCILE_JOB_NAME, searchReconcileHandler } from './handlers/searchReconcileHandler';
import { renewMicrosoftCalendarWebhooks, verifyGoogleCalendarProvisioning } from './handlers/calendarWebhookMaintenanceHandler';
import { renewGoogleGmailWatchSubscriptions } from './handlers/googleGmailWatchRenewalHandler';
import { renewTeamsMeetingArtifactSubscriptions } from './handlers/teamsMeetingArtifactWebhookHandler';
import { renewTelephonyCallSubscriptions } from './handlers/telephonyCallNotificationHandler';
import {
  TELEPHONY_CALL_ARTIFACT_SWEEP_JOB,
  telephonyCallArtifactSweepHandler,
} from './handlers/telephonyCallArtifactHandler';
import {
  recheckDeferredAutoTickets,
  TELEPHONY_DEFERRED_AUTO_TICKET_JOB,
} from './handlers/telephonyDeferredAutoTicketHandler';
import { teamsMeetingSweepHandler, TEAMS_MEETING_SWEEP_JOB } from './handlers/teamsMeetingSweepHandler';
import { reconcileThreecxCallControlHandler, THREECX_CALL_CONTROL_RECONCILE_JOB } from './handlers/threecxCallControlReconcileHandler';
import { backfillThreecxCdrHandler, THREECX_CDR_BACKFILL_JOB } from './handlers/threecxCdrBackfillHandler';
import { refreshZoomPhoneExtensions, ZOOM_EXTENSION_REFRESH_JOB } from './handlers/zoomPhoneEventHandler';
import { reconcileThreecxPhonebookHandler, THREECX_PHONEBOOK_RECONCILE_JOB } from './handlers/threecxPhonebookHandlers';
import { workflowQuotaResumeScanHandler } from './handlers/workflowQuotaResumeScanHandler';
import { cleanupTemporaryFormsJob } from './handlers/cleanupTemporaryFormsJob';
import { cleanupWebhookDeliveriesJob } from './handlers/cleanupWebhookDeliveriesJob';
import { cleanupInboundEmailQuarantineJob } from './handlers/cleanupInboundEmailQuarantineJob';
import { inboundEmailRecoveryHandler } from './handlers/inboundEmailRecoveryHandler';
import { providerDisconnectRetryHandler } from './handlers/providerDisconnectRetryHandler';

const RENEWAL_HORIZON_DAYS = 90;
const MICROSOFT_CALENDAR_RENEWAL_LOOKAHEAD_MINUTES = 180;
let enterpriseDateWorkflowLauncher: DateWorkflowLauncher | undefined;

/** Inject the EE workflow launcher from server startup; this package stays CE-safe. */
export function configureDateTriggerWorkflowLauncher(launcher?: DateWorkflowLauncher): void {
  enterpriseDateWorkflowLauncher = launcher;
}
const WORKFLOW_QUOTA_RESUME_BATCH_SIZE = 100;

// Narrows a tenant job to the tenants that can actually do its work (the
// integration is configured), so the fan-out does not burn a pooled connection
// per tenant just to discover there is nothing to do. Returns distinct tenant ids.
export type TenantSelector = (db: TenantDb) => PromiseLike<Array<{ tenant: string }>>;

/**
 * Aggregate outcome a system job may report so partial failures are not
 * flattened into "succeeded". Returning nothing keeps the historical
 * single-unit success result.
 */
export type MaintenanceJobExecutionOutcome = {
  total: number;
  succeeded: number;
  failed: number;
};

export type MaintenanceJobDef =
  | { scope: 'tenant'; run: (tenantId: string) => Promise<unknown>; tenants?: TenantSelector; concurrency?: number; includeSuspended?: boolean;
      /** Run only for tenants the registered capability filter serves (same contract as a JobDescriptor). */
      capability?: string }
  // System jobs may return anything; a result carrying numeric total/succeeded/
  // failed is treated as an execution outcome, everything else is a single unit.
  | { scope: 'system'; run: () => Promise<unknown> };

const DEFAULT_CONCURRENCY = 10;

const tenantsWithActiveTeams: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('teams_integrations', 'maintenance fanout narrows Teams jobs to tenants with an active integration')
  .where('install_status', 'active')
  .whereNotNull('selected_profile_id')
  .distinct('tenant');

// Co-managed durable meeting work (cleanup_pending / uncertain creation operations, calendar-sync
// intents) must keep draining after the workspace's Teams integration is deactivated, so those
// owners are added to the Teams sweep. Narrow by construction: only rows of co_managed workspaces
// qualify (psa tenants never have such rows and are excluded by the product_code join), and a
// failure here (tables/columns absent) degrades to the native selector.
const IS_CO_MANAGED_WORKSPACE = "EXISTS (SELECT 1 FROM tenants WHERE tenants.tenant = %T.tenant AND tenants.product_code = 'co_managed')";
const tenantsWithTeamsMaintenance: TenantSelector = async (db) => {
  const active = await tenantsWithActiveTeams(db);
  try {
    const operations = await db.unscoped<{ tenant: string }>('co_managed_meeting_creation_operations', 'Teams sweep discovers co-managed creation recovery owners after the Teams integration is deactivated')
      .whereNull('completed_at').whereRaw(IS_CO_MANAGED_WORKSPACE.replace('%T', 'co_managed_meeting_creation_operations')).distinct('tenant');
    const syncs = await db.unscoped<{ tenant: string }>('online_meetings', 'Teams sweep discovers co-managed calendar-sync owners after the Teams integration is deactivated')
      .whereNotNull('co_managed_sync_operation_id').whereRaw(IS_CO_MANAGED_WORKSPACE.replace('%T', 'online_meetings')).distinct('tenant');
    return [...new Map([...active, ...operations, ...syncs].map(row => [row.tenant, row])).values()];
  } catch {
    return active;
  }
};

const tenantsWithInboundEmail: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('email_providers', 'maintenance fanout narrows inbound-email recovery to tenants with an active provider')
  .where('is_active', true)
  .distinct('tenant');

// Calendar maintenance only has work for tenants that have an active provider of that type.
// The provider_type values mirror the CalendarProviderType literals in the EE calendar package,
// which this CE package cannot import.
const tenantsWithActiveCalendarProvider = (providerType: 'google' | 'microsoft'): TenantSelector => (db) => db
  .unscoped<{ tenant: string }>('calendar_providers', `maintenance fanout narrows ${providerType} calendar maintenance to tenants with an active ${providerType} calendar provider`)
  .where('provider_type', providerType)
  .where('is_active', true)
  .distinct('tenant');

const tenantsWithActiveGoogleCalendar = tenantsWithActiveCalendarProvider('google');
const tenantsWithActiveMicrosoftCalendar = tenantsWithActiveCalendarProvider('microsoft');

// 'teams-phone' mirrors TEAMS_PHONE_PROVIDER in @alga-psa/ee-microsoft-teams, which this CE package cannot import.
const tenantsWithActiveTeamsPhone: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('telephony_providers', 'maintenance fanout narrows telephony renewals to tenants with an active Teams Phone provider')
  .where('provider', 'teams-phone')
  .where('status', 'active')
  .distinct('tenant');

// '3cx' mirrors THREECX_PROVIDER in @alga-psa/ee-threecx, which this CE package cannot import.
const tenantsWithActiveThreecx: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('telephony_providers', 'maintenance fanout narrows 3CX call-control reconciliation to tenants with an active 3CX provider')
  .where('provider', '3cx')
  .where('status', 'active')
  .distinct('tenant');

const tenantsWithThreecxCdrImport: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('telephony_providers', 'maintenance fanout narrows 3CX call-history import to tenants that opted in')
  .where('provider', '3cx')
  .where('status', 'active')
  .whereRaw("config->'cdr'->>'enabled' = 'true'")
  .distinct('tenant');

const tenantsWithThreecxPhonebookSync: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('telephony_providers', 'maintenance fanout narrows 3CX phonebook reconciliation to tenants that opted in')
  .where('provider', '3cx')
  .where('status', 'active')
  .whereRaw("config->'phonebook'->>'enabled' = 'true'")
  .distinct('tenant');

// A call whose automatic ticket waits on a technician's claim; without this
// narrowing the re-check would wake every tenant every five minutes. The same
// job is what retires and purges the claims themselves, so a tenant with a
// claim that needs either is woken too — a claim nobody's call ever matched
// would otherwise keep the caller's number and ids for ever. The interval
// mirrors CLAIM_RETENTION_DAYS in @alga-psa/telephony.
const tenantsWithDeferredAutoTickets: TenantSelector = async (db) => {
  const deferred = await db
    .unscoped<{ tenant: string }>('telephony_call_records', 'maintenance fanout narrows the deferred auto-ticket re-check to tenants with a deferred call')
    .where('auto_ticket_state', 'deferred')
    .distinct('tenant');
  try {
    const claims = await db
      .unscoped<{ tenant: string }>('telephony_call_ticket_claims', 'the deferred auto-ticket sweep also expires and purges call ticket claims')
      .whereRaw("(status = 'pending' AND expires_at < now()) OR (status <> 'pending' AND updated_at < now() - interval '7 days')")
      .distinct('tenant');
    return [...new Map([...deferred, ...claims].map((row) => [row.tenant, row])).values()];
  } catch {
    // A missing table (a deployment mid-migration) must not stop the re-check.
    return deferred;
  }
};
const tenantsWithZoomPhone: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('telephony_providers', 'refresh extensions for active Zoom Phone tenants')
  .where('provider', 'zoom-phone')
  .where('status', 'active')
  .distinct('tenant');

// The same sweep deletes expired Zoom media, so it also wakes tenants that only
// have that. The interval mirrors purgeZoomPendingMedia.
const tenantsWithPendingCallArtifacts: TenantSelector = async (db) => {
  const calls = await db
    .unscoped<{ tenant: string }>('telephony_call_records', 'maintenance fanout narrows the call artifact sweep to tenants with calls awaiting artifacts')
    .whereRaw("artifact_status = 'pending' OR voicemail_ticket_due_at <= now()")
    .distinct('tenant');
  try {
    const expired = await db
      .unscoped<{ tenant: string }>('zoom_phone_pending_media', 'the call artifact sweep also deletes expired Zoom media')
      .whereRaw("created_at < now() - interval '7 days'")
      .distinct('tenant');
    return [...new Map([...calls, ...expired].map((row) => [row.tenant, row])).values()];
  } catch {
    // A missing column (a deployment mid-migration) must not stop the sweep.
    return calls;
  }
};

// The per-tenant handlers are the same functions the CE pg-boss runner invokes
// per tenant; here a single global run fans them out across all tenants. System
// jobs run once. Edition gating lives in the schedule wiring, not here.
const MAINTENANCE_JOBS: Record<string, MaintenanceJobDef> = {
  'expired-credits': { scope: 'tenant', run: (tenantId) => expiredCreditsHandler({ tenantId }) },
  'expiring-credits-notification': { scope: 'tenant', run: (tenantId) => expiringCreditsNotificationHandler({ tenantId }) },
  [PREPAID_BALANCE_ALERT_SCAN_JOB]: { scope: 'tenant', run: (tenantId) => prepaidBalanceAlertScanHandler({ tenantId }) },
  'expired-hour-blocks': { scope: 'tenant', run: (tenantId) => expiredHourBlocksHandler({ tenantId }) },
  'expiring-hour-blocks-notification': { scope: 'tenant', run: (tenantId) => expiringHourBlocksNotificationHandler({ tenantId }) },
  'reconcile-bucket-usage': { scope: 'tenant', run: (tenantId) => handleReconcileBucketUsage({ id: `fanout:${tenantId}`, data: { tenantId } } as any) },
  'reconcile-hour-block-allocations': { scope: 'tenant', run: (tenantId) => handleReconcileHourBlockAllocations({ id: `fanout:${tenantId}`, data: { tenantId } } as any) },
  'date-trigger-scan': { scope: 'tenant', run: (tenantId) => createDateTriggerScanHandler(enterpriseDateWorkflowLauncher)({ tenantId }) },
  'process-renewal-queue': { scope: 'tenant', run: (tenantId) => processRenewalQueueHandler({ tenantId, horizonDays: RENEWAL_HORIZON_DAYS }) },
  'auto-close-tickets': { scope: 'tenant', run: (tenantId) => autoCloseTicketsHandler({ tenantId }) },
  [SEARCH_RECONCILE_JOB_NAME]: { scope: 'tenant', run: (tenantId) => searchReconcileHandler({ tenantId }) },
  'verify-google-calendar-pubsub': { scope: 'tenant', run: (tenantId) => verifyGoogleCalendarProvisioning({ tenantId }), tenants: tenantsWithActiveGoogleCalendar },
  // Graph calendar subscriptions last ~60h, so this has to run well inside that. The 180 minute
  // look-ahead is the handler's default, passed explicitly so the cadence and window read together.
  'renew-microsoft-calendar-webhooks': { scope: 'tenant', run: (tenantId) => renewMicrosoftCalendarWebhooks({ tenantId, lookAheadMinutes: MICROSOFT_CALENDAR_RENEWAL_LOOKAHEAD_MINUTES }), tenants: tenantsWithActiveMicrosoftCalendar },
  'renew-google-gmail-watch': { scope: 'tenant', run: (tenantId) => renewGoogleGmailWatchSubscriptions({ tenantId }) },
  'renew-teams-meeting-artifact-subscriptions': { scope: 'tenant', run: (tenantId) => renewTeamsMeetingArtifactSubscriptions({ tenantId }), tenants: tenantsWithActiveTeams },
  'renew-telephony-call-subscriptions': { scope: 'tenant', run: (tenantId) => renewTelephonyCallSubscriptions({ tenantId }), tenants: tenantsWithActiveTeamsPhone },
  [TELEPHONY_CALL_ARTIFACT_SWEEP_JOB]: { scope: 'tenant', run: (tenantId) => telephonyCallArtifactSweepHandler({ tenantId }), tenants: tenantsWithPendingCallArtifacts },
  [TELEPHONY_DEFERRED_AUTO_TICKET_JOB]: { scope: 'tenant', run: (tenantId) => recheckDeferredAutoTickets({ tenantId }), tenants: tenantsWithDeferredAutoTickets },
  [TEAMS_MEETING_SWEEP_JOB]: { scope: 'tenant', run: (tenantId) => teamsMeetingSweepHandler({ tenantId }), tenants: tenantsWithTeamsMaintenance },
  [THREECX_CALL_CONTROL_RECONCILE_JOB]: { scope: 'tenant', run: (tenantId) => reconcileThreecxCallControlHandler({ tenantId }), tenants: tenantsWithActiveThreecx },
  [THREECX_CDR_BACKFILL_JOB]: { scope: 'tenant', run: (tenantId) => backfillThreecxCdrHandler({ tenantId }), tenants: tenantsWithThreecxCdrImport },
  [ZOOM_EXTENSION_REFRESH_JOB]: { scope: 'tenant', run: refreshZoomPhoneExtensions, tenants: tenantsWithZoomPhone },
  [THREECX_PHONEBOOK_RECONCILE_JOB]: { scope: 'tenant', run: (tenantId) => reconcileThreecxPhonebookHandler({ tenantId }), tenants: tenantsWithThreecxPhonebookSync },
  'workflow-quota-resume-scan': { scope: 'system', run: () => workflowQuotaResumeScanHandler({ tenantId: 'system', batchSize: WORKFLOW_QUOTA_RESUME_BATCH_SIZE }) },
  'cleanup-temporary-workflow-forms': { scope: 'system', run: () => cleanupTemporaryFormsJob() },
  'cleanup-webhook-deliveries': { scope: 'system', run: () => cleanupWebhookDeliveriesJob() },
  'cleanup-inbound-email-quarantine': { scope: 'system', run: () => cleanupInboundEmailQuarantineJob() },
  'inbound-email-recovery': { scope: 'tenant', run: (tenantId) => inboundEmailRecoveryHandler({ tenantId }), tenants: tenantsWithInboundEmail, concurrency: 3 },
  'provider-disconnect-retry': { scope: 'tenant', run: (tenantId) => providerDisconnectRetryHandler({ tenantId }) },
  // The sweep owns tenant enumeration and per-tenant advisory locking itself,
  // so it runs once as a system job rather than being fanned out twice. Its
  // per-tenant and per-line failures are aggregated so the maintenance result
  // reports them instead of an unconditional success.
  [CONTRACT_CADENCE_REPLENISHMENT_JOB_NAME]: {
    scope: 'system',
    run: async () => {
      const sweep = await replenishContractCadenceServicePeriodsSweep({
        sourceRunPrefix: 'temporal-contract-cadence-replenishment',
      });
      const lineFailures = sweep.summaries.reduce(
        (count, summary) => count + summary.failures.length,
        0,
      );
      const failed = sweep.tenantsFailed + lineFailures;
      return {
        total: sweep.tenantsProcessed + failed,
        succeeded: sweep.tenantsProcessed,
        failed,
      };
    },
  },
};

export type MaintenanceJobResult = {
  jobName: string;
  scope: 'tenant' | 'system';
  total: number;
  succeeded: number;
  failed: number;
};

/**
 * Add a job whose handler cannot live in this package (it needs the server's
 * domain graph) to the fan-out registry. The server registers these before it
 * subscribes to MAINTENANCE_JOB_REQUESTED, so the Temporal maintenance schedule
 * for the job resolves to a known definition. Re-registering replaces the
 * definition, which keeps dev hot-reload and repeated boots idempotent.
 */
export function registerMaintenanceJob(jobName: string, def: MaintenanceJobDef): void {
  if (getJobDescriptor(jobName)) {
    throw new Error(`registerMaintenanceJob: "${jobName}" is already registered through defineJob`);
  }
  MAINTENANCE_JOBS[jobName] = def;
}

const isNativeMaintenanceJob = (jobName: string): boolean =>
  Object.prototype.hasOwnProperty.call(MAINTENANCE_JOBS, jobName);

// defineJob rejects native names (and this throws if one was defined before load).
setNativeJobProbe(isNativeMaintenanceJob);

// Native names first, then descriptor names (disjoint by construction).
export const listMaintenanceJobNames = (): string[] => {
  const extra = listJobDescriptorNames();
  const native = Object.keys(MAINTENANCE_JOBS);
  return extra.length ? [...native, ...extra] : native;
};

export const isKnownMaintenanceJob = (jobName: string): boolean =>
  Object.prototype.hasOwnProperty.call(MAINTENANCE_JOBS, jobName) || getJobDescriptor(jobName) !== undefined;

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.slice();
  const runners = Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      await worker(item);
    }
  });
  await Promise.all(runners);
}

// Run a maintenance job once across the whole install: system jobs run a single
// time, tenant jobs fan out across all tenants with bounded concurrency and
// per-tenant error isolation (one tenant's failure never aborts the rest).
export async function runMaintenanceJob(
  jobName: string,
  opts: { concurrency?: number } = {},
): Promise<MaintenanceJobResult> {
  const def: MaintenanceJobDef | JobDescriptor | undefined = MAINTENANCE_JOBS[jobName] ?? getJobDescriptor(jobName);
  if (!def) {
    throw new Error(`Unknown maintenance job: ${jobName}`);
  }

  if (def.scope === 'system') {
    const raw = await def.run();
    const outcome = raw && typeof raw === 'object'
      ? (raw as Partial<MaintenanceJobExecutionOutcome>)
      : undefined;
    const total = typeof outcome?.total === 'number' ? outcome.total : 1;
    const succeeded = typeof outcome?.succeeded === 'number' ? outcome.succeeded : 1;
    const failed = typeof outcome?.failed === 'number' ? outcome.failed : 0;
    if (failed > 0) {
      logger.warn('[maintenance] system job completed with failures', {
        jobName,
        total,
        succeeded,
        failed,
      });
    } else {
      logger.info('[maintenance] system job complete', { jobName, total, succeeded, failed });
    }
    return { jobName, scope: 'system', total, succeeded, failed };
  }

  // A capability-gated job never reaches tenant SQL unless the gate is wired.
  const capability = 'capability' in def && typeof def.capability === 'string' ? def.capability : undefined;
  const capabilityFilter = capability ? getJobCapabilityFilter() : undefined;
  if (capability && !capabilityFilter) {
    logger.info('[maintenance] capability-gated job skipped: no capability filter registered', { jobName, capability });
    return { jobName, scope: 'tenant', total: 0, succeeded: 0, failed: 0 };
  }

  const db = tenantDb(await getAdminConnection(), '__maintenance_job_fanout_tenant_enumeration__');
  const tenantQuery = db
    .unscoped<{ tenant: string }>('tenants', 'maintenance fanout enumerates tenants for tenant-scoped jobs');
  if (!def.includeSuspended) tenantQuery.whereNull('suspended_at');
  const active = await tenantQuery.select('tenant');
  let tenants = active;
  if (def.tenants) {
    const eligible = new Set((await def.tenants(db)).map((row) => String(row.tenant)));
    tenants = active.filter((row) => eligible.has(String(row.tenant)));
  }
  if (capability && capabilityFilter) {
    const served = new Set(await capabilityFilter(capability, tenants.map((row) => String(row.tenant))));
    tenants = tenants.filter((row) => served.has(String(row.tenant)));
  }
  let succeeded = 0;
  let failed = 0;

  await runWithConcurrency(tenants, opts.concurrency ?? def.concurrency ?? DEFAULT_CONCURRENCY, async (row: { tenant: string }) => {
    const tenantId = String(row.tenant);
    try {
      await def.run(tenantId);
      succeeded += 1;
    } catch (error) {
      failed += 1;
      logger.warn('[maintenance] tenant run failed', {
        jobName,
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  logger.info('[maintenance] tenant fan-out complete', { jobName, total: tenants.length, succeeded, failed });
  return { jobName, scope: 'tenant', total: tenants.length, succeeded, failed };
}
