import { describe, expect, it } from 'vitest';
import { resolveCeMaintenanceSchedules } from '../../../../../packages/types/src/constants/ceMaintenanceSchedules';
import { MAINTENANCE_FANOUT_SCHEDULES } from '../../../../../packages/types/src/constants/maintenanceFanoutSchedules';
import { SERVER_MAINTENANCE_JOBS } from '../../../lib/jobs/serverMaintenanceJobNames';

describe('service-request-recovery schedule', () => {
  const everyMinute = { jobName: SERVER_MAINTENANCE_JOBS.serviceRequestRecovery, cron: '* * * * *' };

  it('runs every minute in Enterprise and Community', () => {
    expect(MAINTENANCE_FANOUT_SCHEDULES).toContainEqual(everyMinute);
    expect(resolveCeMaintenanceSchedules({ env: {} })).toContainEqual(expect.objectContaining(everyMinute));
  });
});
