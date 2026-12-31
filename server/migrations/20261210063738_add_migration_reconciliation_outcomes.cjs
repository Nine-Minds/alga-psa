'use strict';

/**
 * Persist migration planner reconciliation outcomes on staged records and
 * outcome summary counts on migration jobs.
 *
 * Additive, N-1 safe, and dual-target (plain Postgres + Citus):
 * - All new columns are either nullable or have a constant default (no table rewrite).
 * - Check constraint allows NULL so older writers can continue inserting rows.
 * - Index leads with the Citus distribution column `tenant`.
 */

const STAGED_TABLE = 'migration_staged_records';
const JOBS_TABLE = 'migration_jobs';
const OUTCOME_CHECK = 'chk_migration_staged_records_planned_outcome';
const OUTCOME_INDEX = 'idx_migration_staged_records_planned_outcome';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(STAGED_TABLE)) {
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'planned_outcome'))) {
      await knex.raw(`ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS planned_outcome text`);
    }
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'planned_match_key'))) {
      await knex.raw(`ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS planned_match_key text`);
    }
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'planned_target_entity_type'))) {
      await knex.raw(`ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS planned_target_entity_type text`);
    }
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'planned_target_entity_id'))) {
      await knex.raw(`ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS planned_target_entity_id uuid`);
    }
    if (!(await knex.schema.hasColumn(STAGED_TABLE, 'planned_conflict_candidates'))) {
      await knex.raw(
        `ALTER TABLE ${STAGED_TABLE} ADD COLUMN IF NOT EXISTS planned_conflict_candidates jsonb NOT NULL DEFAULT '[]'::jsonb`
      );
    }

    const existingConstraint = await knex.raw(
      `SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass`,
      [OUTCOME_CHECK, STAGED_TABLE]
    );
    if (existingConstraint.rows.length === 0) {
      await knex.raw(`
        ALTER TABLE ${STAGED_TABLE}
        ADD CONSTRAINT ${OUTCOME_CHECK}
        CHECK (planned_outcome IS NULL OR planned_outcome IN ('matched', 'new', 'skipped', 'conflict'))
        NOT VALID
      `);
    }

    const indexState = await knex.raw(
      `SELECT i.indisvalid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ?`,
      [OUTCOME_INDEX]
    );
    if (indexState.rows.length > 0 && !indexState.rows[0].indisvalid) {
      await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OUTCOME_INDEX}`);
    }
    await knex.raw(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS ${OUTCOME_INDEX}
      ON ${STAGED_TABLE} (tenant, migration_job_id, entity_type, planned_outcome)
    `);
  }

  if (await knex.schema.hasTable(JOBS_TABLE)) {
    if (!(await knex.schema.hasColumn(JOBS_TABLE, 'planned_outcome_counts'))) {
      await knex.raw(`ALTER TABLE ${JOBS_TABLE} ADD COLUMN IF NOT EXISTS planned_outcome_counts jsonb`);
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable(STAGED_TABLE)) {
    await knex.raw(`DROP INDEX IF EXISTS ${OUTCOME_INDEX}`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP CONSTRAINT IF EXISTS ${OUTCOME_CHECK}`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS planned_conflict_candidates`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS planned_target_entity_id`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS planned_target_entity_type`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS planned_match_key`);
    await knex.raw(`ALTER TABLE ${STAGED_TABLE} DROP COLUMN IF EXISTS planned_outcome`);
  }

  if (await knex.schema.hasTable(JOBS_TABLE)) {
    await knex.raw(`ALTER TABLE ${JOBS_TABLE} DROP COLUMN IF EXISTS planned_outcome_counts`);
  }
};

// Citus: ALTER TABLE / CREATE INDEX on distributed tables must not run inside
// a single transaction block alongside other DDL.
exports.config = { transaction: false };
