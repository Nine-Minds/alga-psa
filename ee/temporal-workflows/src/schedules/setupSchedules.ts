import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection, ScheduleOverlapPolicy } from '@temporalio/client';
import { createLogger, format, transports } from 'winston';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin.js';
import {
  listMaintenanceFanoutSchedules,
  registerMaintenanceSchedule,
  SCHEDULE_REMINDER_SCAN_SCHEDULE,
  TIER_FEATURES,
  tierHasFeature,
} from '@alga-psa/types';
import { resolveTenantTier } from '@alga-psa/licensing';
import { seedNinjaOneProactiveRefreshFromStoredCredentials } from '@ee/lib/integrations/ninjaone/proactiveRefresh';
import {
  applianceCheckInWorkflow,
  calendarWebhookMaintenanceWorkflow,
  emailWebhookMaintenanceWorkflow,
  emailPollingReconcileWorkflow,
  entraAllTenantsSyncWorkflow,
  maintenanceJobWorkflow,
  marketingFanoutWorkflow,
} from '../workflows';
import {
  MARKETING_EXPIRE_STALE_TARGETS_JOB,
  MARKETING_FLIP_DUE_POSTS_JOB,
  MARKETING_SEND_SEQUENCE_STEPS_JOB,
  type MarketingJobName,
} from '@alga-psa/marketing/lib/marketingJobContract';
import * as dotenv from 'dotenv';
import {
  processLegacyMaintenanceScheduleDeletions,
  LEGACY_TRACKER_RETIREMENT_ENABLED,
  reconcileLegacyMaintenanceTrackers,
} from './retireLegacyMaintenanceTrackers.js';

dotenv.config();

const logger = createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.json()
  ),
  transports: [
    new transports.Console({
      format: format.combine(format.colorize(), format.simple())
    })
  ]
});

const EMAIL_WORKFLOW_TASK_QUEUE = 'email-domain-workflows';
const ENTRA_WORKFLOW_TASK_QUEUE = 'tenant-workflows';
const ENTRA_SCHEDULE_ID_PREFIX = 'entra-all-tenants-sync-schedule';
const ENTRA_SCHEDULE_DISCOVERY_TENANT = '__entra_schedule_config_discovery__';
const MARKETING_WORKFLOW_TASK_QUEUE = 'tenant-workflows';
const LEGACY_MARKETING_SCHEDULE_PREFIXES = [
  `${MARKETING_FLIP_DUE_POSTS_JOB}:`,
  `${MARKETING_EXPIRE_STALE_TARGETS_JOB}:`,
  `${MARKETING_SEND_SEQUENCE_STEPS_JOB}:`,
] as const;
const MARKETING_FANOUT_SCHEDULES: Array<{
  scheduleId: string;
  jobName: MarketingJobName;
  cron: string;
}> = [
  {
    scheduleId: 'marketing-fanout:flip-due-posts',
    jobName: MARKETING_FLIP_DUE_POSTS_JOB,
    cron: '*/5 * * * *',
  },
  {
    scheduleId: 'marketing-fanout:send-sequence-steps',
    jobName: MARKETING_SEND_SEQUENCE_STEPS_JOB,
    cron: '*/5 * * * *',
  },
  {
    scheduleId: 'marketing-fanout:expire-stale-targets',
    jobName: MARKETING_EXPIRE_STALE_TARGETS_JOB,
    cron: '11 * * * *',
  },
];
// Note: RMM alert reconciliation and Huntress incident polling are NOT set up
// here. They run as per-integration recurring jobs on the job-runner
// abstraction (Temporal Schedules in EE via TemporalJobRunner), converged by
// the reconciler in server/src/lib/jobs/handlers/rmmAlertPollingHandlers.ts.

interface EntraScheduleConfigRow {
  tenantId: string;
  syncEnabled: boolean;
  syncIntervalMinutes: number;
  hasActiveConnection: boolean;
  hasEntraTier: boolean;
}

interface NinjaOneBackfillRow {
  tenantId: string;
  integrationId: string;
  settings: unknown;
}

function isAlreadyExistsError(error: any): boolean {
  return Boolean(
    error?.code === 6 || error?.name === 'ScheduleAlreadyRunning' || error?.message?.includes('AlreadyExists')
  );
}

function isNotFoundError(error: any): boolean {
  return Boolean(error?.code === 5 || error?.name === 'NotFoundError' || error?.message?.includes('NotFound'));
}

function normalizeIntervalMinutes(rawValue: unknown): number {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 1440;
  }

  return Math.max(5, Math.floor(parsed));
}

function microsoftEmailPollingIntervalMinutes(): number {
  const parsed = Number(process.env.MICROSOFT_EMAIL_POLLING_INTERVAL_MINUTES || 3);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 3;
}

function parseSettings(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignored
    }
  }
  return {};
}

async function loadNinjaOneBackfillCandidates(): Promise<NinjaOneBackfillRow[]> {
  const knex = await getAdminConnection();
  const rows = await tenantDb(knex, '__ninjaone_backfill_integration_discovery__')
    .unscoped(
      'rmm_integrations',
      'NinjaOne proactive refresh backfill enumerates active integrations before tenant context is known'
    )
    .where({ provider: 'ninjaone', is_active: true })
    .select([
      'tenant as tenantId',
      'integration_id as integrationId',
      'settings',
    ]);

  return rows.map((row: any) => ({
    tenantId: String(row.tenantId),
    integrationId: String(row.integrationId),
    settings: row.settings,
  }));
}

function shouldBackfillNinjaOneIntegration(row: NinjaOneBackfillRow): boolean {
  const settings = parseSettings(row.settings);
  const lifecycle = (settings.tokenLifecycle || {}) as {
    reconnectRequired?: boolean;
  };

  if (lifecycle.reconnectRequired) {
    return false;
  }

  return true;
}

async function backfillNinjaOneProactiveSchedules(): Promise<void> {
  const rows = await loadNinjaOneBackfillCandidates();
  if (rows.length === 0) {
    return;
  }

  let seeded = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of rows) {
    if (!shouldBackfillNinjaOneIntegration(row)) {
      skipped++;
      continue;
    }

    try {
      const result = await seedNinjaOneProactiveRefreshFromStoredCredentials({
        tenantId: row.tenantId,
        integrationId: row.integrationId,
        source: 'backfill',
      });

      if (result.scheduled) {
        seeded++;
      } else {
        skipped++;
      }
    } catch (error: any) {
      failed++;
      logger.warn('Failed NinjaOne proactive refresh backfill for integration', {
        tenantId: row.tenantId,
        integrationId: row.integrationId,
        error: error?.message || 'Unknown error',
      });
    }
  }

  logger.info('NinjaOne proactive refresh backfill completed', {
    total: rows.length,
    seeded,
    skipped,
    failed,
  });
}

async function upsertSchedule(client: Client, scheduleId: string, input: any): Promise<void> {
  try {
    await client.schedule.create({
      scheduleId,
      spec: input.spec,
      action: input.action,
      policies: input.policies,
    } as any);
    logger.info(`Successfully created schedule: ${scheduleId}`);
  } catch (error: any) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }

    logger.info(`Schedule ${scheduleId} already exists. Updating configuration...`);
    const handle = client.schedule.getHandle(scheduleId);
    await handle.update((prev) => ({
      ...prev,
      spec: input.spec,
      action: input.action,
      policies: input.policies,
    }));
    logger.info(`Successfully updated schedule: ${scheduleId}`);
  }
}

async function deleteScheduleIfExists(client: Client, scheduleId: string): Promise<boolean> {
  try {
    const handle = client.schedule.getHandle(scheduleId);
    await handle.delete();
    logger.info(`Deleted schedule: ${scheduleId}`);
    return true;
  } catch (error: any) {
    if (isNotFoundError(error)) {
      return true;
    }
    logger.warn(`Failed to delete schedule ${scheduleId}: ${error?.message || 'Unknown error'}`);
    return false;
  }
}

async function deleteSchedulesWithPrefixes(
  client: Client,
  label: string,
  prefixes: ReadonlyArray<string>,
): Promise<void> {
  let scanned = 0;
  let matched = 0;
  let deleted = 0;
  let failed = 0;

  for await (const schedule of client.schedule.list()) {
    scanned++;
    const scheduleId = schedule.scheduleId;
    if (!prefixes.some((prefix) => scheduleId.startsWith(prefix))) {
      continue;
    }

    matched++;
    if (await deleteScheduleIfExists(client, scheduleId)) {
      deleted++;
    } else {
      failed++;
    }
  }

  logger.info(`${label} schedule cleanup completed`, {
    scanned,
    matched,
    deleted,
    failed,
  });
}

async function loadEntraScheduleConfigs(): Promise<EntraScheduleConfigRow[]> {
  const knex = await getAdminConnection();
  const db = tenantDb(knex, ENTRA_SCHEDULE_DISCOVERY_TENANT);
  const query = db
    .unscoped(
      'entra_sync_settings as s',
      'Temporal schedule setup enumerates Entra sync settings across tenants'
    );

  db.tenantJoin(query, 'entra_partner_connections as c', 's.tenant', 'c.tenant', {
    type: 'left',
    on: (join) => {
      join.andOn(knex.raw('c.is_active = true'));
    },
  });
  const rows = await query
    .join('tenants as t', 's.tenant', 't.tenant')
    .whereNull('t.suspended_at')
    .select([
      's.tenant as tenantId',
      's.sync_enabled as syncEnabled',
      's.sync_interval_minutes as syncIntervalMinutes',
      'c.connection_id as activeConnectionId',
    ]);

  // Entra sync is tier-gated (Pro+), matching requireEntraAccess in the API
  // guard. Resolving the tier here rather than joining an add-on table is the
  // whole point: the previous add-on join silently deleted the schedules of
  // Pro tenants that the UI and the API both let sync.
  const configs = await Promise.all(rows.map(async (row: any) => {
    const tenantId = String(row.tenantId);
    let hasEntraTier: boolean;
    try {
      hasEntraTier = tierHasFeature(await resolveTenantTier(tenantId), TIER_FEATURES.ENTRA_SYNC);
    } catch (error: any) {
      // A transient tier lookup failure must not delete a working schedule, so
      // drop the tenant from this pass entirely and retry on the next boot.
      logger.warn(
        `Skipping Entra schedule reconciliation for tenant: ${error?.message || 'unknown error'}`,
        { tenantId }
      );
      return null;
    }

    return {
      tenantId,
      syncEnabled: Boolean(row.syncEnabled),
      syncIntervalMinutes: normalizeIntervalMinutes(row.syncIntervalMinutes),
      hasActiveConnection: Boolean(row.activeConnectionId),
      hasEntraTier,
    };
  }));

  return configs.filter((config): config is EntraScheduleConfigRow => config !== null);
}

const LEGACY_RETIREMENT_INTERVAL_MS = 60 * 60 * 1000;

function warnLegacyRetirement(scheduleId: string, error: unknown): void {
  logger.warn('Legacy maintenance schedule retirement deferred', { scheduleId, error });
}

async function retireLegacyMaintenanceSchedules(client: Client, historicalCleanup: boolean, signal?: AbortSignal): Promise<void> {
  const passSignal = signal ?? new AbortController().signal;
  const warn = (scheduleId: string, error: unknown) => {
    if (!passSignal.aborted) warnLegacyRetirement(scheduleId, error);
  };

  while (!passSignal.aborted) {
    try {
      await client.withAbortSignal(passSignal, async () => {
        const knex = await getAdminConnection();
        const { counts, failedDeletions } = await processLegacyMaintenanceScheduleDeletions(knex, client, { signal: passSignal, warn });
        logger.info('Verified legacy maintenance tracker reconciliation completed', counts);
        if (historicalCleanup) {
          const historicalCounts = await reconcileLegacyMaintenanceTrackers(knex, client, {
            apply: true,
            failedDeletions,
            signal: passSignal,
            warn,
          });
          logger.info('Legacy maintenance tracker reconciliation completed', historicalCounts);
        }
      });
    } catch (error) {
      if (!passSignal.aborted) logger.warn('Legacy maintenance schedule retirement pass failed', { error });
    }

    if (!signal || signal.aborted) return;
    // Revisit deferred work and schedules that become absent after a clean pass.
    await delay(LEGACY_RETIREMENT_INTERVAL_MS, undefined, { signal, ref: false });
  }
}

// The worker supplies its lifetime signal. A call without one runs a single pass.
export async function setupSchedules(signal?: AbortSignal): Promise<void> {
  const historicalCleanup = process.env[LEGACY_TRACKER_RETIREMENT_ENABLED] === 'true';
  try {
    while (!signal?.aborted) {
      try {
        await configureSchedules(historicalCleanup, signal);
        return;
      } catch (error) {
        if (signal?.aborted) return;
        logger.error('Failed to set up Temporal schedules', error);
        if (!signal) return;
      }
      await delay(LEGACY_RETIREMENT_INTERVAL_MS, undefined, { signal, ref: false });
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}

async function configureSchedules(historicalCleanup: boolean, signal?: AbortSignal): Promise<void> {
  const temporalAddress = process.env.TEMPORAL_ADDRESS || 'temporal-frontend.temporal.svc.cluster.local:7233';
  const temporalNamespace = process.env.TEMPORAL_NAMESPACE || 'default';

  logger.info('Initializing Temporal Schedules...', { temporalAddress, temporalNamespace });

  let connection: Connection | undefined;
  try {
    // LEVERAGE: pattern temporal-client-connect
    connection = await Connection.connect({ address: temporalAddress });
    const client = new Client({ connection, namespace: temporalNamespace });

    const scheduleId = 'email-webhook-maintenance-schedule';

    await upsertSchedule(client, scheduleId, {
      spec: {
        intervals: [{ every: '15m' }],
      },
      action: {
        type: 'startWorkflow',
        workflowType: emailWebhookMaintenanceWorkflow,
        args: [{ lookAheadMinutes: 1440 }],
        taskQueue: EMAIL_WORKFLOW_TASK_QUEUE,
        workflowExecutionTimeout: '10m',
      },
      policies: {
        overlap: ScheduleOverlapPolicy.SKIP,
        catchupWindow: '1m',
      },
    });

    const pollingScheduleId = 'email-polling-reconcile-schedule';
    await upsertSchedule(client, pollingScheduleId, {
      spec: {
        intervals: [{ every: `${microsoftEmailPollingIntervalMinutes()}m` }],
      },
      action: {
        type: 'startWorkflow',
        workflowType: emailPollingReconcileWorkflow,
        args: [{}],
        taskQueue: EMAIL_WORKFLOW_TASK_QUEUE,
        workflowExecutionTimeout: '10m',
      },
      policies: {
        overlap: ScheduleOverlapPolicy.SKIP,
        catchupWindow: '1m',
      },
    });

    // Calendar webhook maintenance schedule (runs every 30 minutes, checks 3 hours ahead)
    const calendarScheduleId = 'calendar-webhook-maintenance-schedule';
    await upsertSchedule(client, calendarScheduleId, {
      spec: {
        intervals: [{ every: '30m' }],
      },
      action: {
        type: 'startWorkflow',
        workflowType: calendarWebhookMaintenanceWorkflow,
        args: [{ lookAheadMinutes: 180 }],
        taskQueue: EMAIL_WORKFLOW_TASK_QUEUE,
        workflowExecutionTimeout: '10m',
      },
      policies: {
        overlap: ScheduleOverlapPolicy.SKIP,
        catchupWindow: '1m',
      },
    });

    await upsertSchedule(client, 'autopay-reconcile', {
      spec: { cronExpressions: ['0 * * * *'] },
      action: {
        type: 'startWorkflow',
        workflowType: 'autopayReconcileWorkflow',
        args: [],
        taskQueue: 'tenant-workflows',
        workflowExecutionTimeout: '20m',
      },
      policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '1m' },
    });

    // Remove the retired Premium-trial maintenance schedule from existing namespaces.
    await deleteScheduleIfExists(client, 'premium-trial-expiry-schedule');

    // Appliance connected-license check-in (runs daily). Renews this install's
    // connected license token before its ~31-day exp by calling the
    // alga-license /check-in endpoint, and propagates soft-revocation. No-ops on
    // SaaS/cloud (no license_state row) and on non-connected installs
    // (essentials/airgap/CE/trial).
    const applianceCheckInScheduleId = 'appliance-license-check-in-schedule';
    await upsertSchedule(client, applianceCheckInScheduleId, {
      spec: {
        intervals: [{ every: '24h' }],
      },
      action: {
        type: 'startWorkflow',
        workflowType: applianceCheckInWorkflow,
        args: [],
        taskQueue: 'tenant-workflows',
        workflowExecutionTimeout: '10m',
      },
      policies: {
        overlap: ScheduleOverlapPolicy.SKIP,
        catchupWindow: '1m',
      },
    });

    // Trigger one immediate check-in at boot so a box that was powered off (its
    // token aging toward expiry) renews promptly rather than waiting up to 24h.
    // Best-effort — a failed trigger must never block worker startup.
    try {
      await client.schedule.getHandle(applianceCheckInScheduleId).trigger();
      logger.info('Triggered immediate appliance license check-in at boot');
    } catch (error: any) {
      logger.warn(`Failed to trigger boot-time appliance check-in: ${error?.message || 'unknown error'}`);
    }

    // Entra recurring all-tenant sync schedules are created per tenant so each tenant
    // can honor its own configured sync cadence.
    const entraConfigs = await loadEntraScheduleConfigs();
    for (const config of entraConfigs) {
      const tenantScheduleId = `${ENTRA_SCHEDULE_ID_PREFIX}:${config.tenantId}`;
      if (!config.syncEnabled || !config.hasActiveConnection || !config.hasEntraTier) {
        await deleteScheduleIfExists(client, tenantScheduleId);
        continue;
      }

      await upsertSchedule(client, tenantScheduleId, {
        spec: {
          intervals: [{ every: `${config.syncIntervalMinutes}m` }],
        },
        action: {
          type: 'startWorkflow',
          workflowType: entraAllTenantsSyncWorkflow,
          args: [{
            tenantId: config.tenantId,
            trigger: 'scheduled',
          }],
          taskQueue: ENTRA_WORKFLOW_TASK_QUEUE,
          workflowExecutionTimeout: '2h',
        },
        policies: {
          overlap: ScheduleOverlapPolicy.SKIP,
          catchupWindow: '10m',
        },
      });
    }

    await backfillNinjaOneProactiveSchedules();

    // Maintenance jobs that were per-tenant pg-boss crons in CE run on EE as one
    // global Temporal Schedule each, fanning out across tenants server-side.
    // overlap=SKIP + a short catchup window prevent run pile-up and
    // post-downtime replay storms; crons keep their original (UTC) cadence.
    // The server registers the executable descriptor in its own process.
    // The worker only needs the shared schedule data.
    if (!listMaintenanceFanoutSchedules().some(({ jobName }) => jobName === SCHEDULE_REMINDER_SCAN_SCHEDULE.jobName)) {
      registerMaintenanceSchedule(SCHEDULE_REMINDER_SCAN_SCHEDULE);
    }
    for (const { jobName, cron } of listMaintenanceFanoutSchedules()) {
      await upsertSchedule(client, `maintenance-fanout:${jobName}`, {
        spec: {
          cronExpressions: [cron],
        },
        action: {
          type: 'startWorkflow',
          workflowType: maintenanceJobWorkflow,
          args: [{ jobName }],
          taskQueue: ENTRA_WORKFLOW_TASK_QUEUE,
          workflowExecutionTimeout: '20m',
        },
        policies: {
          overlap: ScheduleOverlapPolicy.SKIP,
          catchupWindow: '1m',
        },
      });
    }
    // Retire the temporary archive engine's durable maintenance schedule.
    await deleteScheduleIfExists(client, 'maintenance-fanout:portable-restore-upload-cleanup');

    for (const { scheduleId: marketingScheduleId, jobName, cron } of MARKETING_FANOUT_SCHEDULES) {
      await upsertSchedule(client, marketingScheduleId, {
        spec: {
          cronExpressions: [cron],
        },
        action: {
          type: 'startWorkflow',
          workflowType: marketingFanoutWorkflow,
          args: [{ jobName }],
          taskQueue: MARKETING_WORKFLOW_TASK_QUEUE,
          workflowExecutionTimeout: '1h',
        },
        policies: {
          overlap: ScheduleOverlapPolicy.SKIP,
          catchupWindow: '1m',
        },
      });
    }

    // Cut over only after all global schedules converge. Listing by exact
    // legacy prefixes cannot match the new marketing-fanout:* or
    // maintenance-fanout:* IDs.
    await deleteSchedulesWithPrefixes(client, 'Legacy marketing', LEGACY_MARKETING_SCHEDULE_PREFIXES);
    await retireLegacyMaintenanceSchedules(client, historicalCleanup, signal);

  } finally {
    await connection?.close();
  }
}
