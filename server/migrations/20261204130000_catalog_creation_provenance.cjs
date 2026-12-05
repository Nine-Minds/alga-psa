'use strict';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_catalog'))) return;
  if (!(await knex.schema.hasColumn('service_catalog', 'created_at'))) {
    await knex.schema.alterTable('service_catalog', (table) => table.timestamp('created_at', { useTz: true }).nullable());
  }
  // Rows already present at rollout have no reliable creation timestamp.
  // Treat them as legacy items while new rows receive a real timestamp.
  await knex('service_catalog').whereNull('created_at').update({ created_at: '1970-01-01T00:00:00.000Z' });
  // Do not let a retry skip the backfill/default because column creation already
  // succeeded before a previous non-transactional migration attempt stopped.
  await knex.raw('ALTER TABLE service_catalog ALTER COLUMN created_at SET DEFAULT NOW()');
  await knex.raw('ALTER TABLE service_catalog ALTER COLUMN created_at SET NOT NULL');
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('service_catalog', 'created_at')) {
    await knex.schema.alterTable('service_catalog', (table) => table.dropColumn('created_at'));
  }
};
