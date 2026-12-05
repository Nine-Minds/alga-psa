import { defineJob, getJobDescriptor } from '@alga-psa/jobs/lib/jobDescriptors';
import { SCHEDULE_REMINDER_SCAN_SCHEDULE } from '@alga-psa/types';

const { jobName, cron } = SCHEDULE_REMINDER_SCAN_SCHEDULE;

export function defineScheduleReminderScanJob(): void {
  if (getJobDescriptor(jobName)) return;

  defineJob({
    name: jobName,
    scope: 'tenant',
    schedule: { cron },
    tenants: async (db) => {
      const { purgeExpiredScheduleReminderDeliveries, selectScheduleReminderTenants } = await import('./scheduleReminderScanHandler');
      const { getAdminConnection } = await import('@alga-psa/db/admin');
      const now = new Date();
      const knex = await getAdminConnection();
      const tenants = await selectScheduleReminderTenants(knex, db, now);
      // Retention also runs for tenants that no longer have any eligible entries.
      await purgeExpiredScheduleReminderDeliveries(knex, db, now);
      return tenants;
    },
    run: async (tenant) => {
      const { scanScheduleReminders } = await import('./scheduleReminderScanHandler');
      const { createTenantKnex } = await import('@alga-psa/db');
      const { knex } = await createTenantKnex(tenant);
      return scanScheduleReminders(knex, tenant);
    },
  });
}
