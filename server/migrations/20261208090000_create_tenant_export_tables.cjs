'use strict';
const { distributeLocalTenantTables, hasConstraint } = require('./utils/citusDistribution.cjs');

// Self-serve tenant data export (Settings → Import/Export → Exports). A tenant
// export is its own job record rather than a `migration_jobs` row: that table's
// NOT NULL columns (source_file_name, package_sha256) and preflight fields all
// describe an uploaded package, none of which an export has.
//
// `tenant_export_jobs_active_uk` is the per-tenant running slot: one partial
// unique index makes "only one export at a time" an atomic insert, so two
// concurrent Start requests cannot both schedule a job.

// transaction:false means a stop can land between any two statements, so every
// step below checks for its own result and a re-run picks up wherever the last
// attempt stopped. Nothing here relies on "the table exists" to infer that its
// constraints or indexes do.
async function ensureConstraint(knex, table, name, definition) {
  if (await hasConstraint(knex, table, name)) return;
  await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${definition}`);
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function up(knex) {
  // `error` is the English sentence support reads; `error_code` plus
  // `error_values` is the same failure as something the Exports screen can
  // state in the admin's own language. `job_id` is the edition-aware job
  // runner's id (pg-boss on CE, Temporal on EE); `attempt` counts its runs, and
  // only the current one may change the row.
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tenant_export_jobs (
      tenant uuid NOT NULL,
      export_job_id uuid NOT NULL DEFAULT gen_random_uuid(),
      requested_by uuid NOT NULL,
      state text NOT NULL DEFAULT 'queued',
      formats jsonb NOT NULL DEFAULT '["amp"]'::jsonb,
      include_files boolean NOT NULL DEFAULT true,
      profile text NOT NULL DEFAULT 'tenant_owner',
      job_id text,
      attempt integer NOT NULL DEFAULT 0,
      package_id text,
      progress jsonb NOT NULL DEFAULT '{}'::jsonb,
      row_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
      exclusions jsonb NOT NULL DEFAULT '[]'::jsonb,
      artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,
      error text,
      error_code text,
      error_values jsonb,
      queued_at timestamptz,
      started_at timestamptz,
      cancel_requested_at timestamptz,
      completed_at timestamptz,
      expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT tenant_export_jobs_pkey PRIMARY KEY (tenant, export_job_id)
    )
  `);
  await ensureConstraint(knex, 'tenant_export_jobs', 'tenant_export_jobs_tenant_foreign',
    'FOREIGN KEY (tenant) REFERENCES tenants (tenant)');
  await ensureConstraint(knex, 'tenant_export_jobs', 'tenant_export_jobs_state_check',
    `CHECK (state IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'expired'))`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS tenant_export_jobs_tenant_created_idx
    ON tenant_export_jobs (tenant, created_at)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS tenant_export_jobs_tenant_expiry_idx
    ON tenant_export_jobs (tenant, expires_at)`);
  // The distribution column leads the key, so Citus can enforce it per shard.
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_export_jobs_active_uk
    ON tenant_export_jobs (tenant) WHERE state IN ('queued', 'running')`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tenant_export_downloads (
      tenant uuid NOT NULL,
      download_id uuid NOT NULL DEFAULT gen_random_uuid(),
      export_job_id uuid NOT NULL,
      artifact_kind text NOT NULL,
      user_id uuid NOT NULL,
      downloaded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT tenant_export_downloads_pkey PRIMARY KEY (tenant, download_id)
    )
  `);
  await ensureConstraint(knex, 'tenant_export_downloads', 'tenant_export_downloads_tenant_foreign',
    'FOREIGN KEY (tenant) REFERENCES tenants (tenant)');
  await ensureConstraint(knex, 'tenant_export_downloads', 'tenant_export_downloads_tenant_export_job_id_foreign',
    'FOREIGN KEY (tenant, export_job_id) REFERENCES tenant_export_jobs (tenant, export_job_id) ON DELETE CASCADE');
  await knex.raw(`CREATE INDEX IF NOT EXISTS tenant_export_downloads_tenant_job_idx
    ON tenant_export_downloads (tenant, export_job_id)`);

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
