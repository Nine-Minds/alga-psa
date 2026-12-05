import { createTenantKnex } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import { defineJob } from '@alga-psa/jobs/fanout';
import { SCHEDULE_REMINDER_SCAN_SCHEDULE } from '@alga-psa/types';

const { jobName, cron } = SCHEDULE_REMINDER_SCAN_SCHEDULE;

export function defineScheduleReminderScanJob(): void {
  defineJob({
    name: jobName,
    scope: 'tenant',
    schedule: { cron },
    tenants: async (db) => {
      const { purgeExpiredScheduleReminderDeliveries, selectScheduleReminderTenants } = await import('./scheduleReminderScanHandler');
      const now = new Date();
      const tenants = await selectScheduleReminderTenants(db, now);
      // Retention also runs for tenants that no longer have any eligible entries.
      await purgeExpiredScheduleReminderDeliveries(await getAdminConnection(), db, now);
      return tenants;
    },
    run: async (tenant) => {
      const { scanScheduleReminders } = await import('./scheduleReminderScanHandler');
      const { knex } = await createTenantKnex(tenant);
      return scanScheduleReminders(knex, tenant);
    },
  });
}
