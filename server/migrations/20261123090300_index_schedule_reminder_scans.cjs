const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

exports.config = { transaction: false };

exports.up = async function up(knex) {
  // The maintenance fan-out discovers work across tenants. Tenant-leading indexes
  // still serve each tenant's scan and delete once the fan-out knows the tenant.
  await ensureConcurrentIndex(knex, 'idx_schedule_entries_timed_start', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_schedule_entries_timed_start
    ON schedule_entries (scheduled_start, tenant, entry_id)
    WHERE original_entry_id IS NULL AND NOT is_all_day
  `);
  await ensureConcurrentIndex(knex, 'idx_schedule_reminder_deliveries_expiry', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_schedule_reminder_deliveries_expiry
    ON schedule_entry_reminder_deliveries (created_at) INCLUDE (tenant)
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_schedule_reminder_deliveries_expiry');
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_schedule_entries_timed_start');
};
