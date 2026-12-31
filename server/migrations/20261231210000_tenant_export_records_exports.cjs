'use strict';
const { ensureDistributedConcurrentIndex } = require('./utils/ensureDistributedConcurrentIndex.cjs');

// List and REST exports run on `tenant_export_jobs` beside whole-workspace
// exports. `export_kind` names what such an export holds (NULL for a whole
// workspace), `request` is what was asked for, and `dismissed_at` says that its
// owner closed the notice on the list.
//
// The running slot splits in two: one whole-workspace export per tenant, as
// before, and one records export per person and kind.

const INDEXES = [
  ['tenant_export_jobs_tenant_active_uk', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS tenant_export_jobs_tenant_active_uk
    ON tenant_export_jobs (tenant) WHERE state IN ('queued', 'running') AND export_kind IS NULL`],
  ['tenant_export_jobs_records_active_uk', `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS tenant_export_jobs_records_active_uk
    ON tenant_export_jobs (tenant, requested_by, export_kind) WHERE state IN ('queued', 'running') AND export_kind IS NOT NULL`],
  ['tenant_export_jobs_requester_kind_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS tenant_export_jobs_requester_kind_idx
    ON tenant_export_jobs (tenant, requested_by, export_kind, created_at)`],
];

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  await knex.raw(`ALTER TABLE tenant_export_jobs
    ADD COLUMN IF NOT EXISTS export_kind text,
    ADD COLUMN IF NOT EXISTS request jsonb,
    ADD COLUMN IF NOT EXISTS dismissed_at timestamptz`);
  // The new slots first, then the old one goes: at no moment is there no slot.
  for (const [name, sql] of INDEXES) await ensureDistributedConcurrentIndex(knex, 'tenant_export_jobs', name, sql);
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS tenant_export_jobs_active_uk');
};

/** @param { import("knex").Knex } knex */
exports.down = async function down(knex) {
  // The old slot allows one export per tenant, and the old code would offer a records export as a workspace export.
  await knex.raw('DELETE FROM tenant_export_jobs WHERE export_kind IS NOT NULL');
  await ensureDistributedConcurrentIndex(knex, 'tenant_export_jobs', 'tenant_export_jobs_active_uk',
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS tenant_export_jobs_active_uk
      ON tenant_export_jobs (tenant) WHERE state IN ('queued', 'running')`);
  for (const [name] of INDEXES) await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [name]);
  await knex.raw(`ALTER TABLE tenant_export_jobs
    DROP COLUMN IF EXISTS export_kind, DROP COLUMN IF EXISTS request, DROP COLUMN IF EXISTS dismissed_at`);
};

exports.config = { transaction: false };
