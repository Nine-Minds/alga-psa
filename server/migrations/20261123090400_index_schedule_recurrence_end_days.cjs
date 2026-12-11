const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

exports.config = { transaction: false };

exports.up = async function up(knex) {
  // Keep the expression aligned with constrainScheduleRecurrenceMasters.
  await ensureConcurrentIndex(knex, 'idx_schedule_entries_recurrence_end_day', `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_schedule_entries_recurrence_end_day
    ON schedule_entries (
      (COALESCE(substring(recurrence_pattern->>'endDate' FROM
        '^([0-9]{4}-[0-9]{2}-[0-9]{2})(T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+){0,1}Z){0,1}$'),
        '9999-12-31') COLLATE "C")
    )
    WHERE is_recurring AND recurrence_pattern IS NOT NULL AND original_entry_id IS NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_schedule_entries_recurrence_end_day');
};
