import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runSweepMock = vi.fn();
const listActiveTenantsMock = vi.fn();
const selectEscalationTenantsMock = vi.fn();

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
          table === 'board_notification_rules' ? selectEscalationTenantsMock() : [],
        );
      },
    };
    return builder;
  },
}));

// Stub unrelated handlers imported by @alga-psa/jobs/fanout and registerServerMaintenanceJobs.
const stub = vi.hoisted(() => (...names: string[]) => () => Object.fromEntries(names.map((n) => [n, vi.fn()])));

vi.mock('@alga-psa/jobs/handlers/expiredCreditsHandler', stub('expiredCreditsHandler'));
vi.mock('@alga-psa/jobs/handlers/dateTriggerScanHandler', () => ({ createDateTriggerScanHandler: () => vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/expiringCreditsNotificationHandler', stub('expiringCreditsNotificationHandler'));
vi.mock('@alga-psa/jobs/handlers/reconcileBucketUsageHandler', stub('handleReconcileBucketUsage'));
vi.mock('@alga-psa/jobs/handlers/processRenewalQueueHandler', stub('processRenewalQueueHandler'));
vi.mock('@alga-psa/jobs/handlers/autoCloseTicketsHandler', stub('autoCloseTicketsHandler'));
vi.mock('@alga-psa/jobs/handlers/searchReconcileHandler', () => ({ SEARCH_RECONCILE_JOB_NAME: 'search:reconcile', searchReconcileHandler: vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/calendarWebhookMaintenanceHandler', stub('verifyGoogleCalendarProvisioning'));
vi.mock('@alga-psa/jobs/handlers/googleGmailWatchRenewalHandler', stub('renewGoogleGmailWatchSubscriptions'));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingArtifactWebhookHandler', stub('renewTeamsMeetingArtifactSubscriptions'));
vi.mock('@alga-psa/jobs/handlers/workflowQuotaResumeScanHandler', stub('workflowQuotaResumeScanHandler'));
vi.mock('../../../lib/jobs/handlers/cleanupAiSessionKeysHandler', stub('cleanupAiSessionKeysHandler'));
vi.mock('@alga-psa/jobs/handlers/cleanupTemporaryFormsJob', stub('cleanupTemporaryFormsJob'));
vi.mock('@alga-psa/jobs/handlers/cleanupWebhookDeliveriesJob', stub('cleanupWebhookDeliveriesJob'));
vi.mock('@alga-psa/jobs/handlers/cleanupInboundEmailQuarantineJob', stub('cleanupInboundEmailQuarantineJob'));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingSweepHandler', () => ({ TEAMS_MEETING_SWEEP_JOB: 'sweep-teams-online-meetings', teamsMeetingSweepHandler: vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/inboundEmailRecoveryHandler', stub('inboundEmailRecoveryHandler'));
vi.mock('@alga-psa/jobs/handlers/telephonyCallNotificationHandler', stub('renewTelephonyCallSubscriptions'));
vi.mock('@alga-psa/jobs/handlers/telephonyCallArtifactHandler', () => ({ TELEPHONY_CALL_ARTIFACT_SWEEP_JOB: 'sweep-telephony-call-artifacts', telephonyCallArtifactSweepHandler: vi.fn() }));
vi.mock('@alga-psa/billing/actions/contractCadenceServicePeriodMaterialization', stub('replenishContractCadenceServicePeriodsSweep'));

vi.mock('../../../lib/migrations/cleanupAmpStaging', stub('cleanupAmpStaging'));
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
vi.mock('../../../lib/notifications/boardUnassignedEscalationSweep', () => ({
  runBoardUnassignedEscalationSweep: (...args: unknown[]) => runSweepMock(...args),
}));

import { isKnownMaintenanceJob, runMaintenanceJob } from '@alga-psa/jobs/fanout';
import {
  registerServerMaintenanceJobs,
  tenantsWithBoardUnassignedEscalationRules,
} from '../../../lib/jobs/registerServerMaintenanceJobs';
import { SERVER_MAINTENANCE_JOBS } from '../../../lib/jobs/serverMaintenanceJobNames';

describe('board-unassigned-escalation-sweep registration and TenantSelector (T015)', () => {
  beforeAll(() => {
    registerServerMaintenanceJobs();
  });

  beforeEach(() => {
    runSweepMock.mockReset().mockResolvedValue({
      tenantId: 't',
      candidateCount: 0,
      sentCount: 0,
      cappedCount: 0,
      skippedCount: 0,
      errorCount: 0,
    });
    listActiveTenantsMock.mockReset().mockReturnValue([]);
    selectEscalationTenantsMock.mockReset().mockReturnValue([]);
    queryRecords.length = 0;
  });

  it('registers board-unassigned-escalation-sweep as a known maintenance job', () => {
    expect(SERVER_MAINTENANCE_JOBS.boardUnassignedEscalationSweep).toBe('board-unassigned-escalation-sweep');
    expect(isKnownMaintenanceJob('board-unassigned-escalation-sweep')).toBe(true);
  });

  it('TenantSelector queries board_notification_rules via unscoped with enabled + threshold filters and distinct tenant', async () => {
    const distinctMock = vi.fn().mockResolvedValue([{ tenant: 't-enabled' }]);
    const whereNotNullMock = vi.fn().mockReturnValue({ distinct: distinctMock });
    const whereMock = vi.fn().mockReturnValue({ whereNotNull: whereNotNullMock });
    const unscopedMock = vi.fn().mockReturnValue({ where: whereMock });

    const rows = await tenantsWithBoardUnassignedEscalationRules({ unscoped: unscopedMock } as any);

    expect(unscopedMock).toHaveBeenCalledTimes(1);
    const [table, reason] = unscopedMock.mock.calls[0];
    expect(table).toBe('board_notification_rules');
    expect(typeof reason).toBe('string');
    expect((reason as string).trim().length).toBeGreaterThan(0);
    expect(whereMock).toHaveBeenCalledWith({ is_enabled: true });
    expect(whereNotNullMock).toHaveBeenCalledWith('unassigned_escalation_minutes');
    expect(distinctMock).toHaveBeenCalledWith('tenant');
    expect(rows).toEqual([{ tenant: 't-enabled' }]);
  });

  it('runs the sweep only for active (non-suspended) tenants returned by the selector', async () => {
    listActiveTenantsMock.mockReturnValue([
      { tenant: 'tenant-with-rule' },
      { tenant: 'tenant-without-rule' },
      { tenant: 'tenant-with-rule-2' },
    ]);
    selectEscalationTenantsMock.mockReturnValue([
      { tenant: 'tenant-with-rule' },
      { tenant: 'tenant-suspended' },
      { tenant: 'tenant-with-rule-2' },
    ]);

    const result = await runMaintenanceJob(SERVER_MAINTENANCE_JOBS.boardUnassignedEscalationSweep);

    // Excludes suspended tenants automatically (no includeSuspended: true).
    const tenantsQuery = queryRecords.find((r) => r.table === 'tenants');
    expect(tenantsQuery?.whereNullCalls).toEqual(['suspended_at']);

    // Narrows via board_notification_rules with is_enabled = true and unassigned_escalation_minutes IS NOT NULL.
    const rulesQuery = queryRecords.find((r) => r.table === 'board_notification_rules');
    expect(rulesQuery).toBeDefined();
    expect(rulesQuery?.whereCalls).toEqual([[{ is_enabled: true }]]);
    expect(rulesQuery?.whereNotNullCalls).toEqual(['unassigned_escalation_minutes']);
    expect(rulesQuery?.distinctCols).toEqual(['tenant']);

    expect(runSweepMock).toHaveBeenCalledTimes(2);
    expect(runSweepMock).toHaveBeenCalledWith({ tenantId: 'tenant-with-rule' });
    expect(runSweepMock).toHaveBeenCalledWith({ tenantId: 'tenant-with-rule-2' });
    expect(runSweepMock).not.toHaveBeenCalledWith({ tenantId: 'tenant-without-rule' });
    expect(runSweepMock).not.toHaveBeenCalledWith({ tenantId: 'tenant-suspended' });
    expect(result).toEqual({
      jobName: 'board-unassigned-escalation-sweep',
      scope: 'tenant',
      total: 2,
      succeeded: 2,
      failed: 0,
    });
  });

  it('skips all tenants and stays inert when no tenant has active escalation rules', async () => {
    listActiveTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }]);
    selectEscalationTenantsMock.mockReturnValue([]);

    const result = await runMaintenanceJob(SERVER_MAINTENANCE_JOBS.boardUnassignedEscalationSweep);

    expect(runSweepMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      jobName: 'board-unassigned-escalation-sweep',
      scope: 'tenant',
      total: 0,
      succeeded: 0,
      failed: 0,
    });
  });

  it('bounds tenant fan-out concurrency to 5', async () => {
    const tenants = Array.from({ length: 12 }, (_, i) => ({ tenant: `t-${i + 1}` }));
    listActiveTenantsMock.mockReturnValue(tenants);
    selectEscalationTenantsMock.mockReturnValue(tenants);

    let inFlight = 0;
    let peak = 0;
    runSweepMock.mockImplementation(async ({ tenantId }: { tenantId: string }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { tenantId, candidateCount: 0, sentCount: 0, cappedCount: 0, skippedCount: 0, errorCount: 0 };
    });

    const result = await runMaintenanceJob(SERVER_MAINTENANCE_JOBS.boardUnassignedEscalationSweep);

    expect(result).toEqual({
      jobName: 'board-unassigned-escalation-sweep',
      scope: 'tenant',
      total: 12,
      succeeded: 12,
      failed: 0,
    });
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
  });
});
