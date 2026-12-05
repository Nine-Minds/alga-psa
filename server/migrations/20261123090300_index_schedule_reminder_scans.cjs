exports.up = async function up(knex) {
  // The maintenance fan-out discovers work across tenants. Tenant-leading indexes
  // still serve each tenant's scan and delete once the fan-out knows the tenant.
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_schedule_entries_timed_start
    ON schedule_entries (scheduled_start, tenant, entry_id)
    WHERE original_entry_id IS NULL AND NOT is_all_day
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_schedule_reminder_deliveries_expiry
    ON schedule_entry_reminder_deliveries (created_at) INCLUDE (tenant)
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_schedule_reminder_deliveries_expiry');
  await knex.raw('DROP INDEX IF EXISTS idx_schedule_entries_timed_start');
};
