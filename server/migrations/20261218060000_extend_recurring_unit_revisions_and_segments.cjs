'use strict';

/**
 * Extend recurring-unit revisions and mid-period adjustments for:
 *   1. Optional per-client-assignment (`client_contract_id`) revision scoping
 *      so multiple client assignments sharing a contract template/line never
 *      mutate the shared template or bleed revisions across sibling clients.
 *   2. Multi-segment mid-period true-up adjustments (`segment_key`,
 *      `segment_end_date`) targeting the same canonical next-boundary revision
 *      so two or more dated mid-period quantity changes inside one service
 *      period each contribute their exact covered days without collapsing.
 *
 * Additive and backwards-compatible:
 *   - Legacy `client_contract_id IS NULL` revisions keep their exact uniqueness
 *     via `ux_cl_unit_pricing_revisions_line_effective`.
 *   - Legacy single-change `segment_key IS NULL` adjustments keep their exact
 *     one-adjustment-per-revision uniqueness via
 *     `ux_contract_recurring_unit_adjustments_single_revision`.
 *   - Existing rows are untouched and zero billable data is created.
 */

const {
  hasCitus,
  hasConstraint,
  inLockBoundedTransaction,
  isDistributed,
  truncateLocalHeaps,
} = require('./utils/citusDistribution.cjs');

const REVISIONS = 'contract_line_unit_pricing_revisions';
const HISTORY = 'contract_line_unit_pricing_revision_history';
const ADJUSTMENTS = 'contract_recurring_unit_adjustments';

async function cleanupLocalHeapIfDistributed(knex, tableName) {
  if (!(await hasCitus(knex))) return;
  if (!(await isDistributed(knex, tableName))) return;
  await truncateLocalHeaps(knex, [tableName]);
}

exports.up = async function up(knex) {
  // 1. Optional assignment scoping on revisions and revision history.
  if (await knex.schema.hasTable(REVISIONS)) {
    await knex.raw(`ALTER TABLE ${REVISIONS} ADD COLUMN IF NOT EXISTS client_contract_id uuid`);
  }
  if (await knex.schema.hasTable(HISTORY)) {
    await knex.raw(`ALTER TABLE ${HISTORY} ADD COLUMN IF NOT EXISTS client_contract_id uuid`);
  }

  // 2. Multi-segment metadata on mid-period adjustment ledger.
  if (await knex.schema.hasTable(ADJUSTMENTS)) {
    await knex.raw(`ALTER TABLE ${ADJUSTMENTS} ADD COLUMN IF NOT EXISTS segment_end_date date`);
    await knex.raw(`ALTER TABLE ${ADJUSTMENTS} ADD COLUMN IF NOT EXISTS segment_key text`);
  }

  // 3. Replace legacy unique constraints with concurrent partial unique indexes
  //    (created before dropping the old constraints so uniqueness is never unguarded).
  if (await knex.schema.hasTable(REVISIONS)) {
    await cleanupLocalHeapIfDistributed(knex, REVISIONS);
    await knex.raw(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_cl_unit_pricing_revisions_line_effective
      ON ${REVISIONS} (tenant, contract_line_id, service_id, config_id, effective_period_start)
      WHERE client_contract_id IS NULL
    `);
    await knex.raw(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_cl_unit_pricing_revisions_assignment_effective
      ON ${REVISIONS} (tenant, client_contract_id, contract_line_id, service_id, config_id, effective_period_start)
      WHERE client_contract_id IS NOT NULL
    `);
    await knex.raw(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cl_unit_pricing_revisions_assignment_lookup
      ON ${REVISIONS} (tenant, client_contract_id, contract_line_id, service_id, config_id, effective_period_start)
      WHERE client_contract_id IS NOT NULL
    `);
    if (await hasConstraint(knex, REVISIONS, 'contract_line_unit_pricing_revisions_effective_unique')) {
      await inLockBoundedTransaction(knex, async (trx) => {
        await trx.raw(
          `ALTER TABLE ${REVISIONS} DROP CONSTRAINT IF EXISTS contract_line_unit_pricing_revisions_effective_unique`,
        );
      });
    }
  }

  if (await knex.schema.hasTable(ADJUSTMENTS)) {
    await cleanupLocalHeapIfDistributed(knex, ADJUSTMENTS);
    await knex.raw(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_contract_recurring_unit_adjustments_single_revision
      ON ${ADJUSTMENTS} (tenant, revision_id)
      WHERE segment_key IS NULL
    `);
    await knex.raw(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ux_contract_recurring_unit_adjustments_revision_segment
      ON ${ADJUSTMENTS} (tenant, revision_id, segment_key)
      WHERE segment_key IS NOT NULL
    `);
    await knex.raw(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contract_recurring_unit_adjustments_assignment_line
      ON ${ADJUSTMENTS} (tenant, client_contract_id, contract_line_id, status)
      WHERE client_contract_id IS NOT NULL
    `);
    if (await hasConstraint(knex, ADJUSTMENTS, 'contract_recurring_unit_adjustments_revision_unique')) {
      await inLockBoundedTransaction(knex, async (trx) => {
        // migration-lint: allow 3 - replaced by ux_contract_recurring_unit_adjustments_single_revision and ux_contract_recurring_unit_adjustments_revision_segment built concurrently above
        await trx.raw(
          `ALTER TABLE ${ADJUSTMENTS} DROP CONSTRAINT IF EXISTS contract_recurring_unit_adjustments_revision_unique`,
        );
      });
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable(ADJUSTMENTS)) {
    await knex.raw('DROP INDEX IF EXISTS idx_contract_recurring_unit_adjustments_assignment_line');
    await knex.raw('DROP INDEX IF EXISTS ux_contract_recurring_unit_adjustments_revision_segment');
    await knex.raw('DROP INDEX IF EXISTS ux_contract_recurring_unit_adjustments_single_revision');
    if (!(await hasConstraint(knex, ADJUSTMENTS, 'contract_recurring_unit_adjustments_revision_unique'))) {
      await knex.raw(`
        ALTER TABLE ${ADJUSTMENTS}
        ADD CONSTRAINT contract_recurring_unit_adjustments_revision_unique
        UNIQUE (tenant, revision_id)
      `);
    }
    await knex.raw(`ALTER TABLE ${ADJUSTMENTS} DROP COLUMN IF EXISTS segment_key`);
    await knex.raw(`ALTER TABLE ${ADJUSTMENTS} DROP COLUMN IF EXISTS segment_end_date`);
  }

  if (await knex.schema.hasTable(REVISIONS)) {
    await knex.raw('DROP INDEX IF EXISTS idx_cl_unit_pricing_revisions_assignment_lookup');
    await knex.raw('DROP INDEX IF EXISTS ux_cl_unit_pricing_revisions_assignment_effective');
    await knex.raw('DROP INDEX IF EXISTS ux_cl_unit_pricing_revisions_line_effective');
    if (!(await hasConstraint(knex, REVISIONS, 'contract_line_unit_pricing_revisions_effective_unique'))) {
      await knex.raw(`
        ALTER TABLE ${REVISIONS}
        ADD CONSTRAINT contract_line_unit_pricing_revisions_effective_unique
        UNIQUE (tenant, contract_line_id, service_id, config_id, effective_period_start)
      `);
    }
    await knex.raw(`ALTER TABLE ${REVISIONS} DROP COLUMN IF EXISTS client_contract_id`);
  }

  if (await knex.schema.hasTable(HISTORY)) {
    await knex.raw(`ALTER TABLE ${HISTORY} DROP COLUMN IF EXISTS client_contract_id`);
  }
};

// CREATE INDEX CONCURRENTLY and Citus distributed DDL must not run inside a transaction.
exports.config = { transaction: false };
