'use strict';

/**
 * CSV imports started from a screen ("records imports") run as migration jobs.
 *
 * `migration_jobs.records_import` marks such a job: what kind of record it holds and what happens to existing ones.
 * It is null on every other job, and it is written once, when the job is created. Outcomes gain a structured
 * message, because these imports explain every row to the person who started them.
 *
 * Runs outside a transaction, because the index on clients is built concurrently. Every step checks first, so a
 * deploy that stops halfway finishes on the next run.
 */
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

exports.config = { transaction: false };

async function addColumn(knex, table, column, definition) {
  await knex.raw(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${definition}`);
}

exports.up = async function up(knex) {
  await addColumn(knex, 'migration_jobs', 'records_import', 'jsonb');
  await addColumn(knex, 'migration_jobs', 'records_import_dismissed_at', 'timestamptz');
  await addColumn(knex, 'migration_jobs', 'records_import_purged_at', 'timestamptz');
  await addColumn(knex, 'migration_job_entities', 'updated_count', 'integer NOT NULL DEFAULT 0');
  await addColumn(knex, 'migration_record_outcomes', 'detail', 'jsonb');

  // Records imports match clients by name ignoring case, once per row.
  await ensureConcurrentIndex(knex, 'idx_clients_tenant_lower_name',
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_clients_tenant_lower_name ON clients (tenant, lower(client_name))');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_clients_tenant_lower_name');
  await knex.raw('ALTER TABLE migration_record_outcomes DROP COLUMN IF EXISTS detail');
  await knex.raw('ALTER TABLE migration_job_entities DROP COLUMN IF EXISTS updated_count');
  for (const column of ['records_import_purged_at', 'records_import_dismissed_at', 'records_import']) {
    await knex.raw(`ALTER TABLE migration_jobs DROP COLUMN IF EXISTS ${column}`);
  }
};
