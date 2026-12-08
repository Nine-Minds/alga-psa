'use strict';
const { distributeLocalTenantTables } = require('./utils/citusDistribution.cjs');

// Self-serve tenant data export (Settings → Import/Export → Exports). A tenant
// export is its own job record rather than a `migration_jobs` row: that table's
// NOT NULL columns (source_file_name, package_sha256) and preflight fields all
// describe an uploaded package, none of which an export has.
//
// `tenant_export_jobs_active_uk` is the per-tenant running slot: one partial
// unique index makes "only one export at a time" an atomic insert, so two
// concurrent Start requests cannot both schedule a job.

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function up(knex) {
  // Guarded: with transaction:false a failure after a CREATE (e.g. in the Citus
  // distribution below) must leave the retry able to continue.
  if (!(await knex.schema.hasTable('tenant_export_jobs'))) {
    await knex.schema.createTable('tenant_export_jobs', (table) => {
      table.uuid('tenant').notNullable().references('tenant').inTable('tenants');
      table.uuid('export_job_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('requested_by').notNullable();
      table.text('state').notNullable().defaultTo('queued');
      table.jsonb('formats').notNullable().defaultTo(knex.raw(`'["amp"]'::jsonb`));
      table.boolean('include_files').notNullable().defaultTo(true);
      table.text('profile').notNullable().defaultTo('tenant_owner');
      // The edition-aware job runner's id (pg-boss on CE, Temporal on EE).
      table.text('job_id').nullable();
      table.text('package_id').nullable();
      table.jsonb('progress').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
      table.jsonb('row_counts').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
      table.jsonb('exclusions').notNullable().defaultTo(knex.raw(`'[]'::jsonb`));
      table.jsonb('artifacts').notNullable().defaultTo(knex.raw(`'[]'::jsonb`));
      // `error` is the English sentence support reads; `error_code` plus
      // `error_values` is the same failure as something the Exports screen can
      // state in the admin's own language.
      table.text('error').nullable();
      table.text('error_code').nullable();
      table.jsonb('error_values').nullable();
      table.timestamp('queued_at', { useTz: true }).nullable();
      table.timestamp('started_at', { useTz: true }).nullable();
      table.timestamp('cancel_requested_at', { useTz: true }).nullable();
      table.timestamp('completed_at', { useTz: true }).nullable();
      table.timestamp('expires_at', { useTz: true }).nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'export_job_id']);
      table.index(['tenant', 'created_at'], 'tenant_export_jobs_tenant_created_idx');
      table.index(['tenant', 'expires_at'], 'tenant_export_jobs_tenant_expiry_idx');
    });
    await knex.raw(`
      ALTER TABLE tenant_export_jobs
        ADD CONSTRAINT tenant_export_jobs_state_check
        CHECK (state IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'expired'))
    `);
    // The distribution column leads the key, so Citus can enforce it per shard.
    await knex.raw(`
      CREATE UNIQUE INDEX tenant_export_jobs_active_uk
        ON tenant_export_jobs (tenant)
        WHERE state IN ('queued', 'running')
    `);
  }

  if (!(await knex.schema.hasTable('tenant_export_downloads'))) {
    await knex.schema.createTable('tenant_export_downloads', (table) => {
      table.uuid('tenant').notNullable().references('tenant').inTable('tenants');
      table.uuid('download_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('export_job_id').notNullable();
      table.text('artifact_kind').notNullable();
      table.uuid('user_id').notNullable();
      table.timestamp('downloaded_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'download_id']);
      table
        .foreign(['tenant', 'export_job_id'])
        .references(['tenant', 'export_job_id'])
        .inTable('tenant_export_jobs')
        .onDelete('CASCADE');
      table.index(['tenant', 'export_job_id'], 'tenant_export_downloads_tenant_job_idx');
    });
  }

  await distributeLocalTenantTables(knex, {
    tables: ['tenant_export_jobs', 'tenant_export_downloads'],
    colocateWith: 'tenants',
  });
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('tenant_export_downloads');
  await knex.schema.dropTableIfExists('tenant_export_jobs');
};

// create_distributed_table() must not run inside the migration batch transaction.
exports.config = { transaction: false };
