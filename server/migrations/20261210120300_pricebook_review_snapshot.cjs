exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('migration_jobs', 'reviewed_preview_fingerprint'))) {
    await knex.schema.alterTable('migration_jobs', (table) => table.text('reviewed_preview_fingerprint').nullable());
  }
  if (!(await knex.schema.hasColumn('migration_jobs', 'reviewed_catalog_snapshot'))) {
    await knex.schema.alterTable('migration_jobs', (table) => table.jsonb('reviewed_catalog_snapshot').nullable());
  }
  if (!(await knex.schema.hasColumn('migration_jobs', 'reviewed_impact_snapshot'))) {
    await knex.schema.alterTable('migration_jobs', (table) => table.jsonb('reviewed_impact_snapshot').nullable());
  }
  if (!(await knex.schema.hasColumn('migration_jobs', 'price_book_published_at'))) {
    await knex.schema.alterTable('migration_jobs', (table) => table.timestamp('price_book_published_at', { useTz: true }).nullable());
  }
};

exports.down = async function (knex) {
  for (const column of ['price_book_published_at', 'reviewed_impact_snapshot', 'reviewed_catalog_snapshot', 'reviewed_preview_fingerprint']) {
    if (await knex.schema.hasColumn('migration_jobs', column)) {
      await knex.schema.alterTable('migration_jobs', (table) => table.dropColumn(column));
    }
  }
};
