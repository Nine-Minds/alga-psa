import { describe, expect, it, vi } from 'vitest';
import { resetJobDescriptors } from '@alga-psa/jobs/lib/jobDescriptors';
import { resolveCeMaintenanceSchedules } from '@alga-psa/types';
import { convergeCeMaintenanceSchedules } from '../../../lib/jobs/convergeCeMaintenanceSchedules';

// A worker image that cannot resolve @alga-psa/co-managed must still boot its scheduler: the
// portable-restore hook that used to import it lazily is gone, and nothing replaced it.
const unresolvable = vi.hoisted(() => () => { throw new Error('@alga-psa/co-managed is not resolvable in this worker'); });
vi.mock('@alga-psa/co-managed', unresolvable);
vi.mock('@alga-psa/co-managed/exportAuthorization', unresolvable);
vi.mock('@alga-psa/core/capability', unresolvable);
vi.mock('../../../lib/jobs/index', () => ({
  initializeScheduler: vi.fn(async () => undefined),
  scheduleSearchClientScopeReindexJob: vi.fn(async () => 'job'),
  scheduleOpportunityDisciplineJob: vi.fn(async () => 'job'),
  scheduleOpportunityGeneratorsJob: vi.fn(async () => 'job'),
  scheduleProjectDateReadinessJob: vi.fn(async () => 'job'),
  scheduleOpportunityWeeklyDigestJob: vi.fn(async () => 'job'),
  scheduleDateTriggerScanJob: vi.fn(async () => 'job'),
  scheduleGenerateRecurringTicketsJob: vi.fn(async () => 'job'),
  scheduleQuoteAutoExpirationJob: vi.fn(async () => 'job'),
  scheduleMarketingFlipDuePostsJob: vi.fn(async () => 'job'),
  scheduleMarketingExpireStaleTargetsJob: vi.fn(async () => 'job'),
  scheduleMarketingSendSequenceStepsJob: vi.fn(async () => 'job'),
}));
vi.mock('../../../lib/jobs/marketingScheduleCutover', () => ({ scheduleMarketingJobsForTenant: vi.fn(async () => undefined) }));
vi.mock('../../../lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn(async () => ({})) }));
vi.mock('../../../lib/jobs/convergeCeMaintenanceSchedules', () => ({
  convergeCeMaintenanceSchedules: vi.fn(async () => resolveCeMaintenanceSchedules({})),
}));
vi.mock('server/src/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(() => ({ unscoped: vi.fn(() => ({ whereNull: vi.fn().mockReturnThis(), select: vi.fn(async () => [{ tenant: 't-1' }]) })) })),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe('scheduled-job boot without @alga-psa/co-managed', () => {
  it.each(['community', 'enterprise'])('%s edition initializes without importing co-managed', async (edition) => {
    vi.stubEnv('EDITION', edition);
    vi.stubEnv('NEXT_PUBLIC_EDITION', edition);
    resetJobDescriptors();
    vi.mocked(convergeCeMaintenanceSchedules).mockClear();
    try {
      const { initializeScheduledJobs } = await import('../../../lib/jobs/initializeScheduledJobs');
      await expect(initializeScheduledJobs()).resolves.toBeUndefined();
      if (edition === 'community') {
        expect(convergeCeMaintenanceSchedules).toHaveBeenCalledOnce();
        const [convergence] = vi.mocked(convergeCeMaintenanceSchedules).mock.results;
        await expect(convergence.value).resolves.toContainEqual({ jobName: 'schedule-reminder-scan', cron: '* * * * *' });
      } else {
        expect(convergeCeMaintenanceSchedules).not.toHaveBeenCalled();
      }
    } finally {
      resetJobDescriptors();
      vi.unstubAllEnvs();
    }
  });
});
