'use strict';

const { ensureCompositeFk, ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('migration_jobs')) {
    if (!(await knex.schema.hasColumn('migration_jobs', 'price_book_id'))) {
      await knex.schema.alterTable('migration_jobs', (table) => table.uuid('price_book_id').nullable());
    }
    if (!(await knex.schema.hasColumn('migration_jobs', 'price_book_currency_code'))) {
      await knex.schema.alterTable('migration_jobs', (table) => table.text('price_book_currency_code').nullable());
    }
    if (!(await knex.schema.hasColumn('migration_jobs', 'price_book_import_identity_sha256'))) {
      await knex.schema.alterTable('migration_jobs', (table) => table.text('price_book_import_identity_sha256').nullable());
    }
    await knex.raw(`
      UPDATE migration_jobs
      SET price_book_id = CASE
            WHEN configuration #>> '{priceBook,priceBookId}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (configuration #>> '{priceBook,priceBookId}')::uuid
            ELSE NULL
          END,
          price_book_currency_code = NULLIF(configuration #>> '{priceBook,currency}', '')
      WHERE price_book_id IS NULL AND configuration #> '{priceBook}' IS NOT NULL
    `);
    await ensureCompositeFk(knex, {
      table: 'migration_jobs',
      constraint: 'migration_jobs_price_book_fk',
      columns: ['tenant', 'price_book_id'],
      referencedTable: 'catalog_price_books',
      referencedColumns: ['tenant', 'price_book_id'],
    });
    await knex.raw('CREATE INDEX IF NOT EXISTS migration_jobs_price_book_idx ON migration_jobs (tenant, price_book_id) WHERE price_book_id IS NOT NULL');
    await knex.raw('CREATE UNIQUE INDEX IF NOT EXISTS migration_jobs_price_book_import_identity_uidx ON migration_jobs (tenant, price_book_import_identity_sha256) WHERE price_book_import_identity_sha256 IS NOT NULL');
  }

  if (!(await knex.schema.hasTable('catalog_price_book_staged_prices'))) {
    await knex.schema.createTable('catalog_price_book_staged_prices', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('staged_price_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('migration_job_id').notNullable();
      table.uuid('migration_staged_record_id').nullable();
      table.uuid('price_book_id').notNullable();
      table.uuid('price_id').notNullable();
      table.uuid('service_id').notNullable();
      table.text('currency_code').notNullable();
      table.decimal('rate', 16, 0).notNullable();
      table.date('effective_date').notNullable();
      table.text('primary_currency_code').nullable();
      table.uuid('created_by').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'staged_price_id']);
      table.foreign(['tenant', 'price_book_id']).references(['tenant', 'price_book_id']).inTable('catalog_price_books').onDelete('CASCADE');
      table.foreign(['tenant', 'service_id']).references(['tenant', 'service_id']).inTable('service_catalog').onDelete('CASCADE');
    });
    await knex.raw('CREATE INDEX IF NOT EXISTS catalog_price_book_stage_job_idx ON catalog_price_book_staged_prices (tenant, migration_job_id)');
    await knex.raw('CREATE INDEX IF NOT EXISTS catalog_price_book_stage_book_idx ON catalog_price_book_staged_prices (tenant, price_book_id, effective_date)');
    await knex.raw('CREATE UNIQUE INDEX IF NOT EXISTS catalog_price_book_stage_job_rate_uidx ON catalog_price_book_staged_prices (tenant, migration_job_id, service_id, currency_code)');
  }

  await ensureCompositeFk(knex, {
    table: 'catalog_price_book_staged_prices',
    constraint: 'catalog_price_book_staged_prices_job_fk',
    columns: ['tenant', 'migration_job_id'],
    referencedTable: 'migration_jobs',
    referencedColumns: ['tenant', 'migration_job_id'],
    onDelete: 'CASCADE',
  });
  await ensureTenantDistribution(knex, 'catalog_price_book_staged_prices');
};

exports.down = async function down(_knex) {};
