
exports.up = function up(knex) {
  // A replacement can outlive the original schedule row.
  return knex.raw(`
    ALTER TABLE schedule_entries
      ADD COLUMN IF NOT EXISTS recurrence_series_id uuid,
      ADD COLUMN IF NOT EXISTS recurrence_occurrence_start timestamptz
  `);
};

exports.down = function down(knex) {
  return knex.raw(`
    ALTER TABLE schedule_entries
      DROP COLUMN IF EXISTS recurrence_series_id,
      DROP COLUMN IF EXISTS recurrence_occurrence_start
  `);
};
