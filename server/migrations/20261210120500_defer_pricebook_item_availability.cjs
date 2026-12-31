'use strict';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_catalog'))) return;
  if (!(await knex.schema.hasColumn('service_catalog', 'available_from_price_book_id'))) {
    await knex.schema.alterTable('service_catalog', (table) => table.uuid('available_from_price_book_id').nullable());
  }
  if (!(await knex.schema.hasColumn('service_catalog', 'available_from'))) {
    await knex.schema.alterTable('service_catalog', (table) => table.date('available_from').nullable());
  }
  if (!(await knex.schema.hasColumn('service_catalog', 'available_requested_active'))) {
    await knex.schema.alterTable('service_catalog', (table) => table.boolean('available_requested_active').nullable());
  }
  await knex.raw('CREATE INDEX CONCURRENTLY IF NOT EXISTS service_catalog_pricebook_availability_idx ON service_catalog (tenant, available_from_price_book_id, available_from) WHERE available_from_price_book_id IS NOT NULL');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('service_catalog'))) return;
  await knex.raw('DROP INDEX IF EXISTS service_catalog_pricebook_availability_idx');
  const columns = ['available_requested_active', 'available_from', 'available_from_price_book_id'];
  for (const column of columns) {
    if (await knex.schema.hasColumn('service_catalog', column)) {
      await knex.schema.alterTable('service_catalog', (table) => table.dropColumn(column));
    }
  }
};
