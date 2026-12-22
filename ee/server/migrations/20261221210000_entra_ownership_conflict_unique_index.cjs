/**
 * Migration: Enforce single open directory-scoped ownership-conflict row per identity (EE)
 *
 * Plan: pl-f9418610 ("Shared Microsoft 365 directories across AlgaPSA clients"), Slice S6
 * Features: F021, F029
 *
 * Changes on `entra_contact_reconciliation_queue`:
 *   1. Deduplicates any pre-existing open directory-scoped ownership-conflict rows
 *      sharing `(tenant, managed_tenant_id, entra_tenant_id, entra_object_id)` where
 *      `status = 'open' AND client_id IS NULL AND managed_tenant_id IS NOT NULL
 *       AND (payload->>'reason') = 'ownership_conflict'`, retaining the canonical row
 *      (newest `updated_at`, tie-broken by oldest `created_at` then smallest
 *      `queue_item_id`) and marking extra duplicates `dismissed`.
 *   2. Truncates any stale Citus coordinator-local parent-heap data on
 *      `entra_contact_reconciliation_queue` when distributed so invisible local
 *      heap rows cannot fail the unique index build on Citus (no-op on plain Postgres).
 *   3. Creates Citus-safe tenant-prefixed partial unique index
 *      `ux_entra_reconciliation_queue_open_ownership_conflict` on
 *      `(tenant, managed_tenant_id, entra_tenant_id, entra_object_id)` for open
 *      directory-scoped ownership conflicts so concurrent sync runs upsert atomically
 *      without creating duplicate open items, while allowing historical resolved/dismissed
 *      rows and client-scoped `multiple_email_matches` rows to coexist.
 */

const TABLE_NAME = 'entra_contact_reconciliation_queue';
const UNIQUE_INDEX_NAME = 'ux_entra_reconciliation_queue_open_ownership_conflict';

async function truncateStaleCitusLocalHeap(knex) {
  const citusInstalled = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS has_citus"
  );
  if (!citusInstalled.rows?.[0]?.has_citus) {
    return;
  }

  const distributed = await knex.raw(
    "SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'public.entra_contact_reconciliation_queue'::regclass"
  );
  if ((distributed.rows?.length ?? 0) > 0) {
    await knex.raw(
      "SELECT truncate_local_data_after_distributing_table('public.entra_contact_reconciliation_queue')"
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

  // Deduplicate any pre-existing open directory-scoped ownership-conflict rows per
  // (tenant, managed_tenant_id, entra_tenant_id, entra_object_id) using a tenant-colocated
  // self-join so Citus pushes it directly to each shard without coordinator repartitioning.
  // Retains the newest updated_at (tie-broken by oldest created_at, then smallest queue_item_id).
  await knex.raw(`
    UPDATE entra_contact_reconciliation_queue AS duplicate
    SET status = 'dismissed',
        resolution_action = 'deduplicated_conflict',
        resolved_at = NOW(),
        updated_at = NOW()
    WHERE duplicate.status = 'open'
      AND duplicate.client_id IS NULL
      AND duplicate.managed_tenant_id IS NOT NULL
      AND (duplicate.payload->>'reason') = 'ownership_conflict'
      AND EXISTS (
        SELECT 1
        FROM entra_contact_reconciliation_queue AS keeper
        WHERE keeper.tenant = duplicate.tenant
          AND keeper.managed_tenant_id = duplicate.managed_tenant_id
          AND keeper.entra_tenant_id = duplicate.entra_tenant_id
          AND keeper.entra_object_id = duplicate.entra_object_id
          AND keeper.status = 'open'
          AND keeper.client_id IS NULL
          AND keeper.managed_tenant_id IS NOT NULL
          AND (keeper.payload->>'reason') = 'ownership_conflict'
          AND (
            keeper.updated_at > duplicate.updated_at
            OR (
              keeper.updated_at = duplicate.updated_at
              AND keeper.created_at < duplicate.created_at
            )
            OR (
              keeper.updated_at = duplicate.updated_at
              AND keeper.created_at = duplicate.created_at
              AND keeper.queue_item_id < duplicate.queue_item_id
            )
          )
      )
  `);

  // Clear any invisible coordinator-local parent-heap data left over from
  // create_distributed_table() before creating the unique index on Citus.
  await truncateStaleCitusLocalHeap(knex);

  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${UNIQUE_INDEX_NAME}
    ON entra_contact_reconciliation_queue (tenant, managed_tenant_id, entra_tenant_id, entra_object_id)
    WHERE status = 'open'
      AND client_id IS NULL
      AND managed_tenant_id IS NOT NULL
      AND (payload->>'reason') = 'ownership_conflict'
  `);
};

exports.down = async function down(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    return;
  }

  await knex.raw(`
    DROP INDEX CONCURRENTLY IF EXISTS ${UNIQUE_INDEX_NAME}
  `);
};

// CREATE/DROP INDEX CONCURRENTLY and Citus distributed DDL cannot run in a transaction block.
exports.config = { transaction: false };
