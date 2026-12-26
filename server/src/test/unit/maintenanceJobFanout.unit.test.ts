import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenantHandlerMock = vi.fn();
const systemHandlerMock = vi.fn();
const contractSweepMock = vi.fn();
const listTenantsMock = vi.fn();
// Rows returned for the per-job tenant selector tables (teams_integrations, email_providers).
const selectTenantsMock = vi.fn();
const configuredDateLauncherMock = vi.fn();
const dateScanLauncherCapture = vi.fn();
const selectorTablesSeen: string[] = [];

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => (table: string) => {
    if (table === 'tenants') {
      const builder = {
        whereNull: (column: string) => {
          expect(column).toBe('suspended_at');
          return builder;
        },
        select: (_col: string) => Promise.resolve(listTenantsMock()),
      };
      return builder;
    }
    selectorTablesSeen.push(table);
    const selector = {
      where: () => selector,
      whereNull: () => selector,
      whereNotNull: () => selector,
      whereRaw: () => selector,
      distinct: (_col: string) => Promise.resolve(selectTenantsMock(table)),
    };
    return selector;
  },
}));

// Every handler imported by maintenanceJobFanout must be mocked or the module
// will try to load the real (heavy) handler graph.
vi.mock('@alga-psa/jobs/handlers/expiredCreditsHandler', () => ({ expiredCreditsHandler: (...a: unknown[]) => tenantHandlerMock('expired-credits', ...a) }));
vi.mock('@alga-psa/jobs/handlers/dateTriggerScanHandler', () => ({ createDateTriggerScanHandler: (launcher: unknown) => { dateScanLauncherCapture(launcher); return async ({ tenantId }: { tenantId: string }) => { if (typeof launcher === 'function') await (launcher as Function)({ tenantId, today: '2026-10-01', now: new Date('2026-10-01T12:00:00Z'), timezone: 'UTC', knex: {}, sources: [] }); }; } }));
vi.mock('@alga-psa/jobs/handlers/expiringCreditsNotificationHandler', () => ({ expiringCreditsNotificationHandler: (...a: unknown[]) => tenantHandlerMock('expiring-credits-notification', ...a) }));
vi.mock('@alga-psa/jobs/handlers/reconcileBucketUsageHandler', () => ({ handleReconcileBucketUsage: (...a: unknown[]) => tenantHandlerMock('reconcile-bucket-usage', ...a) }));
vi.mock('@alga-psa/jobs/handlers/processRenewalQueueHandler', () => ({ processRenewalQueueHandler: (...a: unknown[]) => tenantHandlerMock('process-renewal-queue', ...a) }));
vi.mock('@alga-psa/jobs/handlers/autoCloseTicketsHandler', () => ({ autoCloseTicketsHandler: (...a: unknown[]) => tenantHandlerMock('auto-close-tickets', ...a) }));
vi.mock('@alga-psa/jobs/handlers/searchReconcileHandler', () => ({ SEARCH_RECONCILE_JOB_NAME: 'search:reconcile', searchReconcileHandler: (...a: unknown[]) => tenantHandlerMock('search:reconcile', ...a) }));
vi.mock('@alga-psa/jobs/handlers/calendarWebhookMaintenanceHandler', () => ({ verifyGoogleCalendarProvisioning: (...a: unknown[]) => tenantHandlerMock('verify-google-calendar-pubsub', ...a) }));
vi.mock('@alga-psa/jobs/handlers/googleGmailWatchRenewalHandler', () => ({ renewGoogleGmailWatchSubscriptions: (...a: unknown[]) => tenantHandlerMock('renew-google-gmail-watch', ...a) }));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingArtifactWebhookHandler', () => ({ renewTeamsMeetingArtifactSubscriptions: (...a: unknown[]) => tenantHandlerMock('renew-teams-meeting-artifact-subscriptions', ...a) }));
vi.mock('@alga-psa/jobs/handlers/workflowQuotaResumeScanHandler', () => ({ workflowQuotaResumeScanHandler: (...a: unknown[]) => systemHandlerMock('workflow-quota-resume-scan', ...a) }));
vi.mock('@alga-psa/jobs/handlers/cleanupTemporaryFormsJob', () => ({ cleanupTemporaryFormsJob: (...a: unknown[]) => systemHandlerMock('cleanup-temporary-workflow-forms', ...a) }));
vi.mock('@alga-psa/jobs/handlers/cleanupWebhookDeliveriesJob', () => ({ cleanupWebhookDeliveriesJob: (...a: unknown[]) => systemHandlerMock('cleanup-webhook-deliveries', ...a) }));
vi.mock('@alga-psa/jobs/handlers/cleanupInboundEmailQuarantineJob', () => ({ cleanupInboundEmailQuarantineJob: (...a: unknown[]) => systemHandlerMock('cleanup-inbound-email-quarantine', ...a) }));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingSweepHandler', () => ({ TEAMS_MEETING_SWEEP_JOB: 'sweep-teams-online-meetings', teamsMeetingSweepHandler: (...a: unknown[]) => tenantHandlerMock('sweep-teams-online-meetings', ...a) }));
vi.mock('@alga-psa/jobs/handlers/inboundEmailRecoveryHandler', () => ({ inboundEmailRecoveryHandler: (...a: unknown[]) => tenantHandlerMock('inbound-email-recovery', ...a) }));
vi.mock('@alga-psa/jobs/handlers/telephonyCallNotificationHandler', () => ({ renewTelephonyCallSubscriptions: (...a: unknown[]) => tenantHandlerMock('renew-telephony-call-subscriptions', ...a) }));
vi.mock('@alga-psa/jobs/handlers/telephonyCallArtifactHandler', () => ({ TELEPHONY_CALL_ARTIFACT_SWEEP_JOB: 'sweep-telephony-call-artifacts', telephonyCallArtifactSweepHandler: (...a: unknown[]) => tenantHandlerMock('sweep-telephony-call-artifacts', ...a) }));
vi.mock('@alga-psa/billing/actions/contractCadenceServicePeriodMaterialization', () => ({
  replenishContractCadenceServicePeriodsSweep: (...a: unknown[]) => contractSweepMock(...a),
}));

import {
  runMaintenanceJob,
  isKnownMaintenanceJob,
  configureDateTriggerWorkflowLauncher,
  listMaintenanceJobNames,
  registerMaintenanceJob,
} from '@alga-psa/jobs/fanout';
import { MAINTENANCE_FANOUT_SCHEDULES } from '@alga-psa/types';
import { SERVER_MAINTENANCE_JOBS, CE_MAINTENANCE_JOBS } from '../../lib/jobs/serverMaintenanceJobNames';

describe('runMaintenanceJob', () => {
  beforeEach(() => {
    tenantHandlerMock.mockReset();
    systemHandlerMock.mockReset();
    contractSweepMock.mockReset();
    listTenantsMock.mockReset();
    selectTenantsMock.mockReset();
    selectorTablesSeen.length = 0;
    configuredDateLauncherMock.mockReset().mockResolvedValue(undefined);
    dateScanLauncherCapture.mockReset();
    configureDateTriggerWorkflowLauncher(configuredDateLauncherMock as any);
    tenantHandlerMock.mockResolvedValue(undefined);
    systemHandlerMock.mockResolvedValue(undefined);
    contractSweepMock.mockResolvedValue({ tenantsProcessed: 0, tenantsFailed: 0, summaries: [] });
  });

  function sweepSummary(overrides: { failures?: Array<{ contractLineId: string; error: string }> } = {}) {
    return {
      failures: overrides.failures ?? [],
    };
  }

  it('runs a system job once and does not list tenants', async () => {
    const result = await runMaintenanceJob('cleanup-temporary-workflow-forms');
    expect(systemHandlerMock).toHaveBeenCalledTimes(1);
    expect(systemHandlerMock).toHaveBeenCalledWith('cleanup-temporary-workflow-forms');
    expect(listTenantsMock).not.toHaveBeenCalled();
    expect(result).toEqual({ jobName: 'cleanup-temporary-workflow-forms', scope: 'system', total: 1, succeeded: 1, failed: 0 });
  });

  it('fans a tenant job out across every tenant', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }, { tenant: 't3' }]);
    const result = await runMaintenanceJob('auto-close-tickets', { concurrency: 2 });
    expect(tenantHandlerMock).toHaveBeenCalledTimes(3);
    expect(tenantHandlerMock).toHaveBeenCalledWith('auto-close-tickets', { tenantId: 't1' });
    expect(tenantHandlerMock).toHaveBeenCalledWith('auto-close-tickets', { tenantId: 't3' });
    expect(result).toEqual({ jobName: 'auto-close-tickets', scope: 'tenant', total: 3, succeeded: 3, failed: 0 });
  });

  it('isolates a single tenant failure without aborting the rest', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }, { tenant: 't3' }]);
    tenantHandlerMock.mockImplementation((_job: string, data: { tenantId: string }) =>
      data.tenantId === 't2' ? Promise.reject(new Error('boom')) : Promise.resolve(undefined));
    const result = await runMaintenanceJob('process-renewal-queue', { concurrency: 3 });
    expect(tenantHandlerMock).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ jobName: 'process-renewal-queue', scope: 'tenant', total: 3, succeeded: 2, failed: 1 });
  });

  it('passes the renewal horizon to the handler', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }]);
    await runMaintenanceJob('process-renewal-queue');
    expect(tenantHandlerMock).toHaveBeenCalledWith('process-renewal-queue', { tenantId: 't1', horizonDays: 90 });
  });

  it('runs the injected date workflow launcher from the maintenance fanout', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't-date' }]);
    await runMaintenanceJob('date-trigger-scan');
    expect(dateScanLauncherCapture).toHaveBeenCalledOnce();
    expect(configuredDateLauncherMock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-date', today: '2026-10-01', timezone: 'UTC' }));
  });

  it('sweeps call artifacts for a tenant that only has expired Zoom media', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }]);
    selectTenantsMock.mockImplementation((table: string) => (table === 'zoom_phone_pending_media' ? [{ tenant: 't2' }] : []));
    await runMaintenanceJob('sweep-telephony-call-artifacts');
    expect(tenantHandlerMock.mock.calls).toEqual([['sweep-telephony-call-artifacts', { tenantId: 't2' }]]);
  });

  it('does not consult a selector table for jobs that fan out to every tenant', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }]);
    await runMaintenanceJob('auto-close-tickets');
    expect(selectorTablesSeen).toEqual([]);
    expect(selectTenantsMock).not.toHaveBeenCalled();
  });

  it('narrows the Teams sweep to tenants with an active integration (no co-managed rows: native selection unchanged)', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }, { tenant: 't3' }]);
    selectTenantsMock.mockImplementation((table: string) => (table === 'teams_integrations' ? [{ tenant: 't2' }] : []));
    const result = await runMaintenanceJob('sweep-teams-online-meetings');
    expect(selectorTablesSeen).toEqual(['teams_integrations', 'co_managed_meeting_creation_operations', 'online_meetings']);
    expect(tenantHandlerMock).toHaveBeenCalledTimes(1);
    expect(tenantHandlerMock).toHaveBeenCalledWith('sweep-teams-online-meetings', { tenantId: 't2' });
    expect(result).toEqual({ jobName: 'sweep-teams-online-meetings', scope: 'tenant', total: 1, succeeded: 1, failed: 0 });
  });

  it('also sweeps co-managed workspaces with live operations or sync intents after Teams was deactivated, once each', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }, { tenant: 't3' }, { tenant: 't4' }]);
    selectTenantsMock.mockImplementation((table: string) => ({
      teams_integrations: [{ tenant: 't2' }],
      co_managed_meeting_creation_operations: [{ tenant: 't3' }, { tenant: 't2' }],
      online_meetings: [{ tenant: 't4' }],
    } as Record<string, Array<{ tenant: string }>>)[table]);
    const result = await runMaintenanceJob('sweep-teams-online-meetings');
    expect(result.total).toBe(3);
    for (const tenantId of ['t2', 't3', 't4']) {
      expect(tenantHandlerMock).toHaveBeenCalledWith('sweep-teams-online-meetings', { tenantId });
    }
    expect(tenantHandlerMock).not.toHaveBeenCalledWith('sweep-teams-online-meetings', { tenantId: 't1' });
  });

  it('falls back to the native Teams selection when the co-managed tables or columns are absent', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }]);
    selectTenantsMock.mockImplementation((table: string) => {
      if (table === 'teams_integrations') return [{ tenant: 't2' }];
      throw new Error('relation does not exist');
    });
    const result = await runMaintenanceJob('sweep-teams-online-meetings');
    expect(result.total).toBe(1);
    expect(tenantHandlerMock).toHaveBeenCalledWith('sweep-teams-online-meetings', { tenantId: 't2' });
  });

  it('never runs a selected tenant that is suspended', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }]);
    selectTenantsMock.mockImplementation((table: string) => (table === 'teams_integrations' ? [{ tenant: 't1' }, { tenant: 'suspended' }] : []));
    const result = await runMaintenanceJob('sweep-teams-online-meetings');
    expect(tenantHandlerMock).toHaveBeenCalledTimes(1);
    expect(tenantHandlerMock).toHaveBeenCalledWith('sweep-teams-online-meetings', { tenantId: 't1' });
    expect(result.total).toBe(1);
  });

  it('narrows inbound-email recovery to tenants with an active provider and caps its concurrency', async () => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }, { tenant: 't3' }, { tenant: 't4' }]);
    selectTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't3' }, { tenant: 't4' }]);
    let inFlight = 0;
    let peak = 0;
    tenantHandlerMock.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });
    const result = await runMaintenanceJob('inbound-email-recovery');
    expect(selectorTablesSeen).toEqual(['email_providers']);
    expect(tenantHandlerMock).toHaveBeenCalledTimes(3);
    expect(tenantHandlerMock).not.toHaveBeenCalledWith('inbound-email-recovery', { tenantId: 't2' });
    expect(peak).toBeLessThanOrEqual(3);
    expect(result).toEqual({ jobName: 'inbound-email-recovery', scope: 'tenant', total: 3, succeeded: 3, failed: 0 });
  });

  it.each([
    ['renew-teams-meeting-artifact-subscriptions', ['teams_integrations']],
    ['renew-telephony-call-subscriptions', ['telephony_providers']],
    ['sweep-telephony-call-artifacts', ['telephony_call_records', 'zoom_phone_pending_media']],
  ])('narrows %s to tenants selected from %s', async (jobName, tables) => {
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }]);
    selectTenantsMock.mockReturnValue([{ tenant: 't2' }]);
    const result = await runMaintenanceJob(jobName);
    expect(selectorTablesSeen).toEqual(tables);
    expect(tenantHandlerMock).toHaveBeenCalledTimes(1);
    expect(tenantHandlerMock).toHaveBeenCalledWith(jobName, { tenantId: 't2' });
    expect(result.total).toBe(1);
  });

  it('throws for an unknown job name', async () => {
    await expect(runMaintenanceJob('not-a-real-job')).rejects.toThrow(/Unknown maintenance job/);
  });

  it('reports known jobs via isKnownMaintenanceJob', () => {
    expect(isKnownMaintenanceJob('search:reconcile')).toBe(true);
    expect(isKnownMaintenanceJob('sla-timer')).toBe(false);
    expect(isKnownMaintenanceJob('replenishContractCadenceServicePeriods')).toBe(true);
  });

  it('runs contract-cadence replenishment once as a system job', async () => {
    contractSweepMock.mockResolvedValue({
      tenantsProcessed: 3,
      tenantsFailed: 0,
      summaries: [sweepSummary(), sweepSummary(), sweepSummary()],
    });

    const result = await runMaintenanceJob('replenishContractCadenceServicePeriods');

    expect(listTenantsMock).not.toHaveBeenCalled();
    expect(contractSweepMock).toHaveBeenCalledTimes(1);
    expect(contractSweepMock).toHaveBeenCalledWith({
      sourceRunPrefix: 'temporal-contract-cadence-replenishment',
    });
    expect(result).toEqual({
      jobName: 'replenishContractCadenceServicePeriods',
      scope: 'system',
      total: 3,
      succeeded: 3,
      failed: 0,
    });
  });

  it('reports partial contract-cadence failures instead of unconditional success', async () => {
    contractSweepMock.mockResolvedValue({
      tenantsProcessed: 2,
      tenantsFailed: 1,
      summaries: [
        sweepSummary(),
        sweepSummary({ failures: [{ contractLineId: 'line-1', error: 'overlap' }] }),
      ],
    });

    const result = await runMaintenanceJob('replenishContractCadenceServicePeriods');

    // One tenant-level failure plus one line-level failure, none of which the
    // system branch may flatten into succeeded=1.
    expect(result).toEqual({
      jobName: 'replenishContractCadenceServicePeriods',
      scope: 'system',
      total: 4,
      succeeded: 2,
      failed: 2,
    });
  });

  it('propagates a total contract-cadence failure', async () => {
    contractSweepMock.mockRejectedValue(new Error('database unavailable'));

    await expect(runMaintenanceJob('replenishContractCadenceServicePeriods')).rejects.toThrow(
      'database unavailable',
    );
  });

  it('runs a server-registered job through the same fan-out', async () => {
    const serverJob = vi.fn().mockResolvedValue(undefined);
    registerMaintenanceJob('test-server-registered-job', { scope: 'tenant', run: serverJob });
    listTenantsMock.mockReturnValue([{ tenant: 't1' }, { tenant: 't2' }]);

    expect(isKnownMaintenanceJob('test-server-registered-job')).toBe(true);
    const result = await runMaintenanceJob('test-server-registered-job');

    expect(serverJob).toHaveBeenCalledWith('t1');
    expect(serverJob).toHaveBeenCalledWith('t2');
    expect(result).toMatchObject({ scope: 'tenant', total: 2, succeeded: 2, failed: 0 });
  });
});

// EE/appliance runs recurring work only from the worker's maintenance-fanout:*
// schedules. A schedule without a definition fails every tick; a definition
// without a schedule silently never runs in EE (hour-block expiry and
// provider-disconnect retry once shipped that way).
describe('maintenance schedule / fan-out registry parity', () => {
  const scheduled = MAINTENANCE_FANOUT_SCHEDULES.map(({ jobName }) => jobName);
  const serverJobs = Object.values(SERVER_MAINTENANCE_JOBS) as string[];

  it('resolves every Temporal maintenance schedule to a fan-out definition', () => {
    const unresolved = scheduled.filter(
      (jobName) => !isKnownMaintenanceJob(jobName) && !serverJobs.includes(jobName),
    );
    expect(unresolved).toEqual([]);
  });

  it('schedules every fan-out definition on Temporal', () => {
    // CE-only definitions run on pg-boss schedules, never on Temporal.
    const ceOnly = Object.values(CE_MAINTENANCE_JOBS) as string[];
    const definitions = [...listMaintenanceJobNames(), ...serverJobs]
      .filter((jobName) => !jobName.startsWith('test-') && !ceOnly.includes(jobName));
    expect(definitions.filter((jobName) => !scheduled.includes(jobName))).toEqual([]);
  });

  it('runs recurring-ticket generation every 15 minutes, matching the CE pg-boss schedule', () => {
    expect(SERVER_MAINTENANCE_JOBS.generateRecurringTickets).toBe('generate-recurring-tickets');
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual({ jobName: 'generate-recurring-tickets', cron: '*/15 * * * *' });
  });

  it('runs board unassigned escalation sweep every 5 minutes, matching the CE pg-boss schedule', () => {
    expect(SERVER_MAINTENANCE_JOBS.boardUnassignedEscalationSweep).toBe('board-unassigned-escalation-sweep');
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual({ jobName: 'board-unassigned-escalation-sweep', cron: '*/5 * * * *' });
  });

  it('schedules the EE-only marketplace renewal window scan every 15 minutes', () => {
    expect(SERVER_MAINTENANCE_JOBS.marketplaceRenewalWindowScan).toBe('marketplace-renewal-window-scan');
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual({ jobName: 'marketplace-renewal-window-scan', cron: '*/15 * * * *' });
  });

  it('schedules each job exactly once', () => {
    expect(new Set(scheduled).size).toBe(scheduled.length);
  });
});
