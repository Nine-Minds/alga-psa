/**
 * Migration: Enforce single open directory-scoped ownership-conflict row per identity (EE)
 *
 * Plan: pl-f9418610 ("Shared Microsoft 365 directories across AlgaPSA clients"), Slice S6
 * Features: F021, F029
 *
 * Changes on `entra_contact_reconciliation_queue`:
 *   1. Deduplicates any pre-existing open directory-scoped ownership-conflict rows
 *      sharing `(tenant, managed_tenant_id, lower(btrim(entra_tenant_id)), lower(btrim(entra_object_id)))`
 *      where `status = 'open' AND client_id IS NULL AND managed_tenant_id IS NOT NULL
 *      AND (payload->>'reason') = 'ownership_conflict'` in tenant-pinned batches,
 *      retaining the canonical row (newest `updated_at`, tie-broken by oldest `created_at`
 *      then smallest `queue_item_id`) and marking extra duplicates `dismissed`, then
 *      canonicalizes `entra_tenant_id`/`entra_object_id` on surviving open rows so they
 *      match the normalized values written by `queueEntraOwnershipConflictWithDb`.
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
const BATCH_SIZE = 500;

const DEDUPE_TENANT_BATCH_SQL = `
  WITH batch AS MATERIALIZED (
    SELECT duplicate.queue_item_id
    FROM entra_contact_reconciliation_queue AS duplicate
    WHERE duplicate.tenant = ?
      AND duplicate.status = 'open'
      AND duplicate.client_id IS NULL
      AND duplicate.managed_tenant_id IS NOT NULL
      AND (duplicate.payload->>'reason') = 'ownership_conflict'
      AND EXISTS (
        SELECT 1
        FROM entra_contact_reconciliation_queue AS keeper
        WHERE keeper.tenant = duplicate.tenant
          AND keeper.managed_tenant_id = duplicate.managed_tenant_id
          AND lower(btrim(keeper.entra_tenant_id)) = lower(btrim(duplicate.entra_tenant_id))
          AND lower(btrim(keeper.entra_object_id)) = lower(btrim(duplicate.entra_object_id))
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
    LIMIT ?
  )
  UPDATE entra_contact_reconciliation_queue AS duplicate
  SET status = 'dismissed',
      resolution_action = 'deduplicated_conflict',
      resolved_at = NOW(),
      updated_at = NOW()
  FROM batch
  WHERE duplicate.tenant = ?
    AND duplicate.queue_item_id = batch.queue_item_id
`;

const NORMALIZE_TENANT_BATCH_SQL = `
  WITH batch AS MATERIALIZED (
    SELECT queue_item_id
    FROM entra_contact_reconciliation_queue
    WHERE tenant = ?
      AND status = 'open'
      AND client_id IS NULL
      AND managed_tenant_id IS NOT NULL
      AND (payload->>'reason') = 'ownership_conflict'
      AND (
        entra_tenant_id <> lower(btrim(entra_tenant_id))
        OR entra_object_id <> lower(btrim(entra_object_id))
      )
    LIMIT ?
  )
  UPDATE entra_contact_reconciliation_queue AS row_to_normalize
  SET entra_tenant_id = lower(btrim(row_to_normalize.entra_tenant_id)),
      entra_object_id = lower(btrim(row_to_normalize.entra_object_id)),
      updated_at = NOW()
  FROM batch
  WHERE row_to_normalize.tenant = ?
    AND row_to_normalize.queue_item_id = batch.queue_item_id
`;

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

async function runTenantBatchLoop(knex, tenant, sql) {
  for (;;) {
    const result = await knex.raw(sql, [tenant, BATCH_SIZE, tenant]);
    const updated = typeof result.rowCount === 'number' ? result.rowCount : 0;
    if (updated < BATCH_SIZE) {
      break;
    }
  }
}

exports.up = async function up(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    throw new Error(
      `${TABLE_NAME} does not exist; run the Entra Phase 1 schema migration first`
    );
  }

  // Find tenants holding open directory-scoped ownership conflicts so each cleanup
  // pass runs in bounded, tenant-pinned batches (single-shard routed on Citus).
  const tenantResult = await knex.raw(`
    SELECT DISTINCT tenant
    FROM entra_contact_reconciliation_queue
    WHERE status = 'open'
      AND client_id IS NULL
      AND managed_tenant_id IS NOT NULL
      AND (payload->>'reason') = 'ownership_conflict'
  `);
  const tenants = (tenantResult.rows || [])
    .map((row) => row.tenant)
    .filter(Boolean);

  for (const tenant of tenants) {
    await runTenantBatchLoop(knex, tenant, DEDUPE_TENANT_BATCH_SQL);
    await runTenantBatchLoop(knex, tenant, NORMALIZE_TENANT_BATCH_SQL);
  }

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
