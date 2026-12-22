/**
 * Migration: Admits multiple active client mappings per managed Entra directory (EE)
 *
 * Plan: pl-f9418610 ("Shared Microsoft 365 directories across AlgaPSA clients"), Slice S1
 * Features: F001, F002, F003, F004
 *
 * Changes on `entra_client_tenant_mappings`:
 *   1. Adds per-mapping columns idempotently while preserving all existing rows,
 *      IDs, pending suggestions, portal settings, filters, and links:
 *        - `partition_criteria` (jsonb, nullable, default NULL)
 *        - `deactivate_excluded_contacts` (boolean, nullable, default NULL)
 *        - `revision` (integer, NOT NULL, default 1, CHECK (revision >= 1))
 *   2. Truncates any stale Citus coordinator-local parent-heap data on
 *      `entra_client_tenant_mappings` before building unique indexes.
 *   3. Replaces `ux_entra_client_tenant_mappings_active` with two Citus-safe
 *      tenant-prefixed partial unique indexes (built BEFORE dropping the legacy
 *      index so uniqueness protection has no gap and retries stay idempotent):
 *        - `ux_entra_client_tenant_mappings_active_client`
 *          ON (tenant, managed_tenant_id, client_id)
 *          WHERE is_active = true AND client_id IS NOT NULL
 *        - `ux_entra_client_tenant_mappings_active_unassigned`
 *          ON (tenant, managed_tenant_id)
 *          WHERE is_active = true AND client_id IS NULL
 *
 * DOWN STRATEGY — atomic preflight + fail-closed DDL (`transaction: false` is
 * required for CREATE/DROP INDEX CONCURRENTLY and Citus DDL compatibility):
 *   1. Preflight runs inside its own explicit transaction under
 *      `LOCK TABLE entra_client_tenant_mappings IN ACCESS EXCLUSIVE MODE` and
 *      counts any `(tenant, managed_tenant_id)` group with more than one
 *      `is_active = true` row (catching both multi-client siblings and an active
 *      assigned mapping coexisting with an active unassigned suggestion).
 *      If any conflicting group exists, the transaction rolls back and `down`
 *      throws with the conflicting counts and operator remedy, leaving all
 *      schema and data untouched.
 *   2. When preflight passes, `down` restores `ux_entra_client_tenant_mappings_active`
 *      FIRST (fail-closed: any duplicate introduced after lock release causes the
 *      unique index build to fail before any new index or column is dropped),
 *      then drops the two replacement partial unique indexes and three new
 *      columns.
 */

const TABLE_NAME = 'entra_client_tenant_mappings';
const LEGACY_ACTIVE_INDEX = 'ux_entra_client_tenant_mappings_active';
const ACTIVE_CLIENT_INDEX = 'ux_entra_client_tenant_mappings_active_client';
const ACTIVE_UNASSIGNED_INDEX = 'ux_entra_client_tenant_mappings_active_unassigned';
const REVISION_CHECK_CONSTRAINT = 'chk_entra_client_tenant_mappings_revision_positive';

async function truncateStaleCitusLocalHeap(knex) {
  const citusInstalled = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS has_citus"
  );
  if (!citusInstalled.rows?.[0]?.has_citus) {
    return;
  }

  const distributed = await knex.raw(
    "SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'public.entra_client_tenant_mappings'::regclass"
  );
  if ((distributed.rows?.length ?? 0) > 0) {
    await knex.raw(
      "SELECT truncate_local_data_after_distributing_table('public.entra_client_tenant_mappings')"
    );
  }
}

exports.up = async function up(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    throw new Error(
      `${TABLE_NAME} does not exist; run the Entra Phase 1 schema migration first`
    );
  }

  await knex.raw(`
    ALTER TABLE entra_client_tenant_mappings
      ADD COLUMN IF NOT EXISTS partition_criteria jsonb DEFAULT NULL
  `);

  await knex.raw(`
    ALTER TABLE entra_client_tenant_mappings
      ADD COLUMN IF NOT EXISTS deactivate_excluded_contacts boolean DEFAULT NULL
  `);

  await knex.raw(`
    ALTER TABLE entra_client_tenant_mappings
      ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1
      CONSTRAINT ${REVISION_CHECK_CONSTRAINT} CHECK (revision >= 1)
  `);

  // Clear any invisible coordinator-local parent-heap data left over from
  // create_distributed_table() before creating new unique indexes on Citus.
  await truncateStaleCitusLocalHeap(knex);

  // Build both replacement partial unique indexes BEFORE dropping the legacy
  // active index so there is never an unprotected uniqueness gap.
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${ACTIVE_CLIENT_INDEX}
    ON entra_client_tenant_mappings (tenant, managed_tenant_id, client_id)
    WHERE is_active = true AND client_id IS NOT NULL
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${ACTIVE_UNASSIGNED_INDEX}
    ON entra_client_tenant_mappings (tenant, managed_tenant_id)
    WHERE is_active = true AND client_id IS NULL
  `);

  await knex.raw(`
    DROP INDEX CONCURRENTLY IF EXISTS ${LEGACY_ACTIVE_INDEX}
  `);
};

exports.down = async function down(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    return;
  }

  // ATOMIC PREFLIGHT — hold ACCESS EXCLUSIVE while counting active sibling
  // groups so concurrent writers cannot slip past the check.
  await knex.transaction(async (trx) => {
    await trx.raw('LOCK TABLE entra_client_tenant_mappings IN ACCESS EXCLUSIVE MODE');

    const conflictResult = await trx.raw(`
      SELECT
        count(*)::int AS conflicting_directory_count,
        coalesce(sum(active_count), 0)::int AS conflicting_mapping_count
      FROM (
        SELECT tenant, managed_tenant_id, count(*)::int AS active_count
        FROM entra_client_tenant_mappings
        WHERE is_active = true
        GROUP BY tenant, managed_tenant_id
        HAVING count(*) > 1
      ) conflicts
    `);

    const conflictingDirectories = Number(
      conflictResult.rows?.[0]?.conflicting_directory_count ?? 0
    );
    const conflictingMappings = Number(
      conflictResult.rows?.[0]?.conflicting_mapping_count ?? 0
    );

    if (conflictingDirectories > 0) {
      throw new Error(
        `Refusing to roll back 20261220120000_entra_shared_tenant_client_mappings: ` +
          `${TABLE_NAME} has ${conflictingDirectories} managed directory group(s) ` +
          `(${conflictingMappings} active mapping row(s)) with more than one ` +
          `is_active = true mapping for the same (tenant, managed_tenant_id). ` +
          `The legacy ${LEGACY_ACTIVE_INDEX} index admits at most one active mapping per directory. ` +
          `Consolidate or deactivate sibling active mappings (including any active unassigned ` +
          `suggestion coexisting with an active client mapping) so at most one active row ` +
          `remains per (tenant, managed_tenant_id), then re-run the rollback. ` +
          `No schema or data was modified.`
      );
    }
  });

  await truncateStaleCitusLocalHeap(knex);

  // FAIL-CLOSED DDL — restore the stricter legacy unique index BEFORE dropping
  // the new partial unique indexes or columns. Non-concurrent CREATE UNIQUE INDEX
  // is atomic (leaves no INVALID index on failure) and refuses immediately if a
  // sibling row raced in after the preflight lock released.
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS ${LEGACY_ACTIVE_INDEX}
    ON entra_client_tenant_mappings (tenant, managed_tenant_id)
    WHERE is_active = true
  `);

  await knex.raw(`DROP INDEX IF EXISTS ${ACTIVE_CLIENT_INDEX}`);
  await knex.raw(`DROP INDEX IF EXISTS ${ACTIVE_UNASSIGNED_INDEX}`);

  await knex.raw(`
    ALTER TABLE entra_client_tenant_mappings
      DROP CONSTRAINT IF EXISTS ${REVISION_CHECK_CONSTRAINT},
      DROP COLUMN IF EXISTS partition_criteria,
      DROP COLUMN IF EXISTS deactivate_excluded_contacts,
      DROP COLUMN IF EXISTS revision
  `);
};

// CREATE/DROP INDEX CONCURRENTLY and Citus distributed DDL cannot run in a transaction block.
exports.config = { transaction: false };
