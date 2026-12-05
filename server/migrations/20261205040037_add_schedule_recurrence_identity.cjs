
exports.up = function up(knex) {
  return knex.schema.alterTable('schedule_entries', (table) => {
    // A replacement can outlive the original schedule row.
    table.uuid('recurrence_series_id');
    table.timestamp('recurrence_occurrence_start', { useTz: true });
  });
};

exports.down = function down(knex) {
  return knex.schema.alterTable('schedule_entries', (table) => {
    table.dropColumns('recurrence_series_id', 'recurrence_occurrence_start');
  });
};
