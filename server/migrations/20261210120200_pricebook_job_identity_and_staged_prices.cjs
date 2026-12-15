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
    for (;;) {
      const updated = await knex.raw(`
        WITH batch AS (
          SELECT tenant, migration_job_id
          FROM migration_jobs
          WHERE price_book_id IS NULL
            AND configuration #>> '{priceBook,priceBookId}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          LIMIT 1000
        )
        UPDATE migration_jobs m
        SET price_book_id = (m.configuration #>> '{priceBook,priceBookId}')::uuid,
            price_book_currency_code = NULLIF(m.configuration #>> '{priceBook,currency}', '')
        FROM batch
        WHERE m.tenant = batch.tenant AND m.migration_job_id = batch.migration_job_id
      `);
      if ((updated.rowCount ?? 0) < 1000) break;
    }
    await ensureCompositeFk(knex, {
      table: 'migration_jobs',
      constraint: 'migration_jobs_price_book_fk',
      columns: ['tenant', 'price_book_id'],
      referencedTable: 'catalog_price_books',
      referencedColumns: ['tenant', 'price_book_id'],
    });
    await knex.raw('CREATE INDEX CONCURRENTLY IF NOT EXISTS migration_jobs_price_book_idx ON migration_jobs (tenant, price_book_id) WHERE price_book_id IS NOT NULL');
    await knex.raw('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS migration_jobs_price_book_import_identity_uidx ON migration_jobs (tenant, price_book_import_identity_sha256) WHERE price_book_import_identity_sha256 IS NOT NULL');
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
    });
  }

  // These are also needed when a prior run created the table and was
  // interrupted before all indexes were installed. The applier relies on the
  // unique key for its idempotent ON CONFLICT writes.
  await knex.raw('CREATE INDEX IF NOT EXISTS catalog_price_book_stage_job_idx ON catalog_price_book_staged_prices (tenant, migration_job_id)');
  await knex.raw('CREATE INDEX IF NOT EXISTS catalog_price_book_stage_book_idx ON catalog_price_book_staged_prices (tenant, price_book_id, effective_date)');
  await knex.raw('CREATE UNIQUE INDEX IF NOT EXISTS catalog_price_book_stage_job_rate_uidx ON catalog_price_book_staged_prices (tenant, migration_job_id, service_id, currency_code)');

  // A prior interrupted run may have left the old inline FKs on this local
  // table. Citus needs the referrer distributed and colocated before any of
  // these composite constraints are considered.
  await knex.raw(`
    DO $$ DECLARE fk RECORD;
    BEGIN
      FOR fk IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'catalog_price_book_staged_prices'::regclass AND contype = 'f'
      LOOP
        EXECUTE format('ALTER TABLE catalog_price_book_staged_prices DROP CONSTRAINT %I', fk.conname);
      END LOOP;
    END $$;
  `);
  await ensureTenantDistribution(knex, 'catalog_price_book_staged_prices');
  await ensureCompositeFk(knex, {
    table: 'catalog_price_book_staged_prices',
    constraint: 'catalog_price_book_staged_prices_job_fk',
    columns: ['tenant', 'migration_job_id'],
    referencedTable: 'migration_jobs',
    referencedColumns: ['tenant', 'migration_job_id'],
    onDelete: 'CASCADE',
  });
  await ensureCompositeFk(knex, {
    table: 'catalog_price_book_staged_prices',
    constraint: 'catalog_price_book_staged_prices_book_fk',
    columns: ['tenant', 'price_book_id'],
    referencedTable: 'catalog_price_books',
    referencedColumns: ['tenant', 'price_book_id'],
    onDelete: 'CASCADE',
  });
  await ensureCompositeFk(knex, {
    table: 'catalog_price_book_staged_prices',
    constraint: 'catalog_price_book_staged_prices_service_fk',
    columns: ['tenant', 'service_id'],
    referencedTable: 'service_catalog',
    referencedColumns: ['tenant', 'service_id'],
    onDelete: 'CASCADE',
  });
};

exports.down = async function down(_knex) {};
