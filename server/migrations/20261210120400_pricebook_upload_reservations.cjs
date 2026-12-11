'use strict';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('migration_jobs'))) return;
  if (!(await knex.schema.hasColumn('migration_jobs', 'price_book_upload_token'))) {
    await knex.schema.alterTable('migration_jobs', (table) => table.uuid('price_book_upload_token').nullable());
  }
  if (!(await knex.schema.hasColumn('migration_jobs', 'price_book_upload_started_at'))) {
    await knex.schema.alterTable('migration_jobs', (table) => table.timestamp('price_book_upload_started_at', { useTz: true }).nullable());
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('migration_jobs'))) return;
  if (await knex.schema.hasColumn('migration_jobs', 'price_book_upload_started_at')) {
    await knex.schema.alterTable('migration_jobs', (table) => table.dropColumn('price_book_upload_started_at'));
  }
  if (await knex.schema.hasColumn('migration_jobs', 'price_book_upload_token')) {
    await knex.schema.alterTable('migration_jobs', (table) => table.dropColumn('price_book_upload_token'));
  }
};
