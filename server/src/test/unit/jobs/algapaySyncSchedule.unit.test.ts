import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runTenantSyncMock = vi.fn();
const createEngineMock = vi.fn();
const listActiveTenantsMock = vi.fn();
const selectAlgaPayTenantsMock = vi.fn();

interface QueryCallRecord {
  table: string;
  whereCalls: unknown[][];
  whereNullCalls: string[];
  whereNotNullCalls: string[];
  distinctCols: string[];
}

const queryRecords: QueryCallRecord[] = [];

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => (table: string) => {
    const record: QueryCallRecord = {
      table,
      whereCalls: [],
      whereNullCalls: [],
      whereNotNullCalls: [],
      distinctCols: [],
    };
    queryRecords.push(record);

    const builder: any = {
      where: (...args: unknown[]) => {
        record.whereCalls.push(args);
        return builder;
      },
      whereNull: (column: string) => {
        record.whereNullCalls.push(column);
        return builder;
      },
      whereNotNull: (column: string) => {
        record.whereNotNullCalls.push(column);
        return builder;
      },
      select: (_col: string) =>
        Promise.resolve(table === 'tenants' ? listActiveTenantsMock() : []),
      distinct: (column: string) => {
        record.distinctCols.push(column);
        return Promise.resolve(
          table === 'algapay_connections' ? selectAlgaPayTenantsMock() : [],
        );
      },
    };
    return builder;
  },
}));

const stub = vi.hoisted(() => (...names: string[]) => () =>
  Object.fromEntries(names.map((n) => [n, vi.fn()])),
);

vi.mock('@alga-psa/jobs/handlers/expiredCreditsHandler', stub('expiredCreditsHandler'));
vi.mock('@alga-psa/jobs/handlers/dateTriggerScanHandler', () => ({
  createDateTriggerScanHandler: () => vi.fn(),
}));
vi.mock('@alga-psa/jobs/handlers/expiringCreditsNotificationHandler', stub('expiringCreditsNotificationHandler'));
vi.mock('@alga-psa/jobs/handlers/reconcileBucketUsageHandler', stub('handleReconcileBucketUsage'));
vi.mock('@alga-psa/jobs/handlers/processRenewalQueueHandler', stub('processRenewalQueueHandler'));
vi.mock('@alga-psa/jobs/handlers/autoCloseTicketsHandler', stub('autoCloseTicketsHandler'));
vi.mock('@alga-psa/jobs/handlers/searchReconcileHandler', () => ({
  SEARCH_RECONCILE_JOB_NAME: 'search:reconcile',
  searchReconcileHandler: vi.fn(),
}));
vi.mock('@alga-psa/jobs/handlers/calendarWebhookMaintenanceHandler', stub('verifyGoogleCalendarProvisioning'));
vi.mock('@alga-psa/jobs/handlers/googleGmailWatchRenewalHandler', stub('renewGoogleGmailWatchSubscriptions'));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingArtifactWebhookHandler', stub('renewTeamsMeetingArtifactSubscriptions'));
vi.mock('@alga-psa/jobs/handlers/workflowQuotaResumeScanHandler', stub('workflowQuotaResumeScanHandler'));
vi.mock('../../../lib/jobs/handlers/cleanupAiSessionKeysHandler', stub('cleanupAiSessionKeysHandler'));
vi.mock('@alga-psa/jobs/handlers/cleanupTemporaryFormsJob', stub('cleanupTemporaryFormsJob'));
vi.mock('@alga-psa/jobs/handlers/cleanupWebhookDeliveriesJob', stub('cleanupWebhookDeliveriesJob'));
vi.mock('@alga-psa/jobs/handlers/cleanupInboundEmailQuarantineJob', stub('cleanupInboundEmailQuarantineJob'));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingSweepHandler', () => ({
  TEAMS_MEETING_SWEEP_JOB: 'sweep-teams-online-meetings',
  teamsMeetingSweepHandler: vi.fn(),
}));
vi.mock('@alga-psa/jobs/handlers/inboundEmailRecoveryHandler', stub('inboundEmailRecoveryHandler'));
vi.mock('@alga-psa/jobs/handlers/telephonyCallNotificationHandler', stub('renewTelephonyCallSubscriptions'));
vi.mock('@alga-psa/jobs/handlers/telephonyCallArtifactHandler', () => ({
  TELEPHONY_CALL_ARTIFACT_SWEEP_JOB: 'sweep-telephony-call-artifacts',
  telephonyCallArtifactSweepHandler: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/contractCadenceServicePeriodMaterialization', stub('replenishContractCadenceServicePeriodsSweep'));
vi.mock('../../../lib/migrations/cleanupAmpStaging', stub('cleanupAmpStaging', 'cleanupMigrationSources', 'cleanupOrphanedMigrationUploads'));
vi.mock('../../../lib/migrations/migrationRunnerRecovery', stub('reclaimAbandonedPreparations'));
vi.mock('@alga-psa/storage/fileUploadTransaction', stub('recoverFileUploads'));
vi.mock('@alga-psa/documents/lib/documentUploadSessions', stub('expireUploadSessions'));
vi.mock('../../../lib/jobs/handlers/lowStockNotificationHandler', stub('lowStockNotificationHandler'));
vi.mock('../../../lib/jobs/handlers/opportunityDisciplineHandler', stub('opportunityDisciplineHandler'));
vi.mock('../../../lib/jobs/handlers/opportunityGeneratorsHandler', stub('opportunityGeneratorsHandler'));
vi.mock('../../../lib/jobs/handlers/opportunityWeeklyDigestHandler', stub('opportunityWeeklyDigestHandler'));
vi.mock('../../../lib/jobs/handlers/projectDateReadinessHandler', stub('projectDateReadinessHandler'));
vi.mock('../../../lib/jobs/handlers/accountingSyncCycleHandler', stub('accountingSyncCycleHandler'));
vi.mock('../../../lib/jobs/handlers/huduAutoSyncHandler', stub('huduAutoSyncHandler'));
vi.mock('../../../lib/jobs/handlers/publishScheduledCommentHandler', stub('reconcileScheduledCommentPublications'));
vi.mock('../../../lib/jobs/tenantPeriodMaintenance', stub('createClientContractLineCyclesForAllTenants', 'createNextTimePeriodForTenant'));
vi.mock('../../../lib/jobs/handlers/generateRecurringTicketsHandler', stub('generateRecurringTicketsHandler', 'tenantsWithActiveRecurringTickets'));
vi.mock('../../../lib/jobs/capabilityJobFilter', stub('wireJobCapabilityFilter'));
vi.mock('../../../lib/jobs/handlers/coManagedSlaObservationJob', stub('defineCoManagedSlaObservationJob'));
vi.mock('../../../lib/jobs/initializeJobRunner', stub('initializeJobRunner'));
vi.mock('../../../lib/jobs/handlers/coManagedUploadCleanupHandler', stub('registerCoManagedUploadCleanup'));
vi.mock('../../../lib/jobs/handlers/scheduleReminderScanJob', stub('defineScheduleReminderScanJob'));
vi.mock('../../../lib/notifications/boardUnassignedEscalationSweep', stub('runBoardUnassignedEscalationSweep'));

vi.mock('@alga-psa/billing/services/algapay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/billing/services/algapay')>();
  return {
    ...actual,
    createServerAlgaPaySyncEngine: (...args: unknown[]) => createEngineMock(...args),
  };
});

import { isKnownMaintenanceJob, runMaintenanceJob } from '@alga-psa/jobs/fanout';
import {
  CE_SHARED_MAINTENANCE_JOBS,
  MAINTENANCE_FANOUT_SCHEDULES,
  resolveCeMaintenanceSchedules,
} from '@alga-psa/types';
import {
  ALGAPAY_SYNC_JOB,
  algapaySyncHandler,
  tenantsWithAlgaPaySyncWork,
} from '../../../lib/jobs/handlers/algapaySyncHandler';
import { registerServerMaintenanceJobs } from '../../../lib/jobs/registerServerMaintenanceJobs';
import { SERVER_MAINTENANCE_JOBS } from '../../../lib/jobs/serverMaintenanceJobNames';

const repoRoot = resolve(__dirname, '../../../../..');

describe('AlgaPay sync job wiring, CE/EE parity, and dark-mode no-op (S5)', () => {
  const savedEnv = {
    ALGAPAY_ENVIRONMENT: process.env.ALGAPAY_ENVIRONMENT,
    ALGAPAY_INSTALLATION_ID: process.env.ALGAPAY_INSTALLATION_ID,
  };

  beforeAll(() => {
    registerServerMaintenanceJobs();
  });

  beforeEach(() => {
    runTenantSyncMock.mockReset().mockResolvedValue({
      tenant: 't',
      skipped: false,
      connectionsProcessed: 1,
      connectionsFailed: 0,
      results: [],
    });
    createEngineMock.mockReset().mockResolvedValue({
      runTenantSync: runTenantSyncMock,
    });
    listActiveTenantsMock.mockReset().mockReturnValue([]);
    selectAlgaPayTenantsMock.mockReset().mockReturnValue([]);
    queryRecords.length = 0;

    if (savedEnv.ALGAPAY_ENVIRONMENT === undefined) delete process.env.ALGAPAY_ENVIRONMENT;
    else process.env.ALGAPAY_ENVIRONMENT = savedEnv.ALGAPAY_ENVIRONMENT;
    if (savedEnv.ALGAPAY_INSTALLATION_ID === undefined) delete process.env.ALGAPAY_INSTALLATION_ID;
    else process.env.ALGAPAY_INSTALLATION_ID = savedEnv.ALGAPAY_INSTALLATION_ID;
  });

  it('registers algapay-sync across SERVER_MAINTENANCE_JOBS, EE Temporal schedules, and CE pg-boss schedules', () => {
    expect(SERVER_MAINTENANCE_JOBS.algapaySync).toBe('algapay-sync');
    expect(ALGAPAY_SYNC_JOB).toBe('algapay-sync');
    expect(isKnownMaintenanceJob('algapay-sync')).toBe(true);
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual({
      jobName: 'algapay-sync',
      cron: '*/1 * * * *',
    });
    expect(CE_SHARED_MAINTENANCE_JOBS).toContain('algapay-sync');
    const ceSchedules = resolveCeMaintenanceSchedules({});
    expect(ceSchedules).toContainEqual({ jobName: 'algapay-sync', cron: '*/1 * * * *' });
  });

  it('schedules accepted future-credit work independently in EE and CE', () => {
    const jobName = SERVER_MAINTENANCE_JOBS.algapayAdjustmentCredit;
    expect(isKnownMaintenanceJob(jobName)).toBe(true);
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual({ jobName, cron: '*/1 * * * *' });
    expect(resolveCeMaintenanceSchedules({})).toContainEqual({ jobName, cron: '*/1 * * * *' });
  });

  it('schedules refund and credit notice delivery in EE and CE', () => {
    const jobName = SERVER_MAINTENANCE_JOBS.algapayAdjustmentNotices;
    expect(isKnownMaintenanceJob(jobName)).toBe(true);
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual({ jobName, cron: '*/1 * * * *' });
    expect(resolveCeMaintenanceSchedules({})).toContainEqual({ jobName, cron: '*/1 * * * *' });

    // Keep the email/notification delivery graph out of the maintenance registry's boot import graph.
    const regSrc = readFileSync(resolve(repoRoot, 'server/src/lib/jobs/registerServerMaintenanceJobs.ts'), 'utf8');
    expect(regSrc).not.toMatch(/^import\s+.*from\s+['"]\.\/handlers\/algapayAdjustmentNoticeHandler['"]/m);
    expect(regSrc).toContain("import('./handlers/algapayAdjustmentNoticeHandler')");
  });

  it('is registered outside includeEnterprise in registerAllHandlers.ts and has zero EE imports across S5 files', () => {
    const regSrc = readFileSync(resolve(repoRoot, 'server/src/lib/jobs/registerAllHandlers.ts'), 'utf8');
    const algapayIdx = regSrc.indexOf('name: ALGAPAY_SYNC_JOB');
    const enterpriseIdx = regSrc.indexOf('if (includeEnterprise)');
    expect(algapayIdx).toBeGreaterThan(-1);
    expect(enterpriseIdx).toBeGreaterThan(-1);
    expect(algapayIdx).toBeLessThan(enterpriseIdx);

    const s5Files = [
      'packages/billing/src/services/algapay/syncPolicy.ts',
      'packages/billing/src/services/algapay/syncRegistry.ts',
      'packages/billing/src/services/algapay/syncStore.ts',
      'packages/billing/src/services/algapay/syncObservability.ts',
      'packages/billing/src/services/algapay/syncEngine.ts',
      'server/src/lib/jobs/handlers/algapaySyncHandler.ts',
    ];
    for (const relPath of s5Files) {
      const src = readFileSync(resolve(repoRoot, relPath), 'utf8');
      expect(src, `${relPath} must not import @enterprise/`).not.toMatch(
        /(?:from|import\s*\(|require\s*\()\s*['"][^'"]*@enterprise\//,
      );
      expect(src, `${relPath} must not import ee/`).not.toMatch(
        /(?:from|import\s*\(|require\s*\()\s*['"][^'"]*ee\//,
      );
    }
  });

  it('is a zero-work no-op when AlgaPay env vars are unset (dark posture)', async () => {
    const result = await algapaySyncHandler(
      { tenantId: 'tenant-dark' },
      { env: {}, createEngine: createEngineMock },
    );
    expect(result).toEqual({
      tenantId: 'tenant-dark',
      skipped: true,
      reason: 'not_configured',
      connectionsProcessed: 0,
      connectionsFailed: 0,
    });
    expect(createEngineMock).not.toHaveBeenCalled();
    expect(runTenantSyncMock).not.toHaveBeenCalled();
  });

  it('returns skipped no-op when configured but tenant has no eligible connections', async () => {
    runTenantSyncMock.mockResolvedValue({
      tenant: 'tenant-unconnected',
      skipped: true,
      connectionsProcessed: 0,
      connectionsFailed: 0,
      results: [],
    });

    const result = await algapaySyncHandler(
      { tenantId: 'tenant-unconnected' },
      {
        env: { ALGAPAY_ENVIRONMENT: 'sandbox', ALGAPAY_INSTALLATION_ID: 'inst-1' },
        createEngine: createEngineMock,
      },
    );
    expect(result).toEqual({
      tenantId: 'tenant-unconnected',
      skipped: true,
      reason: 'no_connections',
      connectionsProcessed: 0,
      connectionsFailed: 0,
    });
  });

  it('selects tenants with an active connection or accepted credit resolution', async () => {
    const connections = vi.fn().mockResolvedValue([{ tenant: 't-connected' }]);
    const held = vi.fn().mockResolvedValue([
      { tenant: 't-connected' }, { tenant: 't-disconnected-with-credit' },
    ]);
    const whereConnections = vi.fn().mockReturnValue({ distinct: connections });
    const whereHeld = vi.fn().mockReturnValue({ distinct: held });
    const unscoped = vi.fn()
      .mockReturnValueOnce({ where: whereConnections })
      .mockReturnValueOnce({ where: whereHeld });

    const rows = await tenantsWithAlgaPaySyncWork({ unscoped } as any);
    expect(unscoped).toHaveBeenCalledWith('algapay_connections', expect.stringContaining('AlgaPay'));
    expect(unscoped).toHaveBeenCalledWith('algapay_command_outbox', expect.stringContaining('AlgaPay'));
    expect(whereConnections).toHaveBeenCalledWith('status', '!=', 'disconnected');
    expect(whereHeld).toHaveBeenCalledWith('status', 'held_for_credit');
    expect(rows).toEqual([{ tenant: 't-connected' }, { tenant: 't-disconnected-with-credit' }]);
  });

  it('fans out only to active non-suspended tenants with non-disconnected connections and caps concurrency at 3', async () => {
    process.env.ALGAPAY_ENVIRONMENT = 'sandbox';
    process.env.ALGAPAY_INSTALLATION_ID = 'inst-fanout';

    const connectedTenants = Array.from({ length: 8 }, (_, i) => ({ tenant: `t-conn-${i + 1}` }));
    listActiveTenantsMock.mockReturnValue([
      ...connectedTenants,
      { tenant: 't-unconnected' },
    ]);
    selectAlgaPayTenantsMock.mockReturnValue([
      ...connectedTenants,
      { tenant: 't-suspended' },
    ]);

    let inFlight = 0;
    let peak = 0;
    runTenantSyncMock.mockImplementation(async (tenantId: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return {
        tenant: tenantId,
        skipped: false,
        connectionsProcessed: 1,
        connectionsFailed: 0,
        results: [],
      };
    });

    const result = await runMaintenanceJob(SERVER_MAINTENANCE_JOBS.algapaySync);

    expect(result).toEqual({
      jobName: 'algapay-sync',
      scope: 'tenant',
      total: 8,
      succeeded: 8,
      failed: 0,
    });
    expect(runTenantSyncMock).toHaveBeenCalledTimes(8);
    expect(runTenantSyncMock).not.toHaveBeenCalledWith('t-unconnected');
    expect(runTenantSyncMock).not.toHaveBeenCalledWith('t-suspended');
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });
});
