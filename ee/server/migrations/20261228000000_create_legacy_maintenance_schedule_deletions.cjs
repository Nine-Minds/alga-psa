// Coordinator-local worker bookkeeping keyed by Temporal namespace identity.
// The worker's admin connection owns this cutover. No tenant tables are joined.
const tableName = 'legacy_maintenance_schedule_deletions';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(tableName)) return;

  await knex.schema.createTable(tableName, (table) => {
    table.text('namespace_id').notNullable();
    table.text('schedule_id').notNullable();
    table.timestamp('observed_at', { useTz: true, precision: 3 }).notNullable();
    table.timestamp('deleted_at', { useTz: true }).nullable();
    table.primary(['namespace_id', 'schedule_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(tableName);
};
