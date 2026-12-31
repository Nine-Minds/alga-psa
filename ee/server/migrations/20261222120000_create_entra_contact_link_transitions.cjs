/**
 * Migration: Create additive Entra contact link transition-history table and
 * retained-exclusion discrepancy deduplication index (EE).
 *
 * Plan: pl-f9418610 ("Shared Microsoft 365 directories across AlgaPSA clients"), Slice S7
 * Features: F025, F026, F027, F028
 *
 * Keeps `entra_contact_links` as the single canonical current-owner pointer
 * (`ux_entra_contact_links_entra_identity` stays intact) while adding:
 *   1. `entra_contact_link_transitions` — immutable, tenant-distributed history of
 *      applied `transfer`, `exclusion`, `departure`, and `return` transitions so
 *      cross-client moves, exclusions, leavers, and returns preserve full audit
 *      provenance and prior client-local contact associations.
 *   2. `ux_entra_reconciliation_queue_open_excluded_retained` — Citus-safe partial
 *      unique index deduplicating open client-scoped retained-exclusion discrepancies
 *      (`payload->>'reason' = 'excluded_contact_retained'`) without affecting
 *      `multiple_email_matches` or directory-scoped `ownership_conflict` rows.
 */

const TABLE_NAME = 'entra_contact_link_transitions';
const KIND_CHECK_CONSTRAINT_NAME = 'chk_entra_contact_link_transitions_kind';
const QUEUE_TABLE_NAME = 'entra_contact_reconciliation_queue';
const RETAINED_EXCLUSION_INDEX_NAME =
  'ux_entra_reconciliation_queue_open_excluded_retained';

const isCitusEnabled = async (knex) => {
  const result = await knex.raw(`
    SELECT EXISTS (
      SELECT 1 FROM pg_extension WHERE extname = 'citus'
    ) AS enabled
  `);
  return Boolean(result.rows?.[0]?.enabled);
};

const isTableDistributed = async (knex, tableName) => {
  const result = await knex.raw(
    `
      SELECT EXISTS (
        SELECT 1
        FROM pg_dist_partition
        WHERE logicalrelid = ?::regclass
      ) AS distributed
    `,
    [tableName]
  );
  return Boolean(result.rows?.[0]?.distributed);
};

const ensureDistributedTable = async (knex, tableName) => {
  const exists = await knex.schema.hasTable(tableName);
  if (!exists) {
    return;
  }
  const distributed = await isTableDistributed(knex, tableName);
  if (distributed) {
    return;
  }
  await knex.raw(
    `SELECT create_distributed_table('${tableName}', 'tenant', colocate_with => 'tenants')`
  );
};

const truncateStaleCitusLocalHeap = async (knex, tableName) => {
  const citusInstalled = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS has_citus"
  );
  if (!citusInstalled.rows?.[0]?.has_citus) {
    return;
  }
  const distributed = await knex.raw(
    `SELECT 1 FROM pg_dist_partition WHERE logicalrelid = ?::regclass`,
    [`public.${tableName}`]
  );
  if ((distributed.rows?.length ?? 0) > 0) {
    await knex.raw(
      `SELECT truncate_local_data_after_distributing_table('public.${tableName}')`
    );
  }
};

const findRetainedExclusionIndex = async (knex) => {
  const result = await knex.raw(
    `SELECT i.indisvalid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.${QUEUE_TABLE_NAME}'::regclass
       AND c.relname = ?`,
    [RETAINED_EXCLUSION_INDEX_NAME]
  );
  return result.rows?.[0] ?? null;
};

exports.up = async function up(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    await knex.schema.createTable(TABLE_NAME, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('transition_id')
        .defaultTo(knex.raw('gen_random_uuid()'))
        .notNullable();
      table.uuid('link_id');
      table.uuid('managed_tenant_id');
      table.text('entra_tenant_id').notNullable();
      table.text('entra_object_id').notNullable();
      table.text('transition_kind').notNullable();
      table.text('reason');
      table.uuid('from_client_id');
      table.uuid('from_contact_name_id');
      table.uuid('from_mapping_id');
      table.uuid('to_client_id');
      table.uuid('to_contact_name_id');
      table.uuid('to_mapping_id');
      table.boolean('source_deactivated').notNullable().defaultTo(false);
      table.boolean('discrepancy_surfaced').notNullable().defaultTo(false);
      table.text('snapshot_id');
      table.text('snapshot_revision');
      table.uuid('sync_run_id');
      table.jsonb('metadata').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
      table.timestamp('applied_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'transition_id']);
      table.foreign('tenant').references('tenants.tenant').onDelete('CASCADE');
    });
  }

  const kindCheckExists = await knex.raw(
    `SELECT 1
     FROM pg_constraint
     WHERE conrelid = 'public.${TABLE_NAME}'::regclass
       AND conname = ?`,
    [KIND_CHECK_CONSTRAINT_NAME]
  );
  if ((kindCheckExists.rows?.length ?? 0) === 0) {
    await knex.raw(`
      ALTER TABLE ${TABLE_NAME}
        ADD CONSTRAINT ${KIND_CHECK_CONSTRAINT_NAME}
        CHECK (transition_kind IN ('transfer', 'exclusion', 'departure', 'return'))
    `);
  }

  const inRecovery = await knex.raw('SELECT pg_is_in_recovery() AS in_recovery');
  if (!inRecovery.rows?.[0]?.in_recovery && (await isCitusEnabled(knex))) {
    await ensureDistributedTable(knex, TABLE_NAME);
  }

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_contact_link_transitions_identity
    ON ${TABLE_NAME} (tenant, entra_tenant_id, entra_object_id, applied_at DESC)
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_contact_link_transitions_link
    ON ${TABLE_NAME} (tenant, link_id, applied_at DESC)
    WHERE link_id IS NOT NULL
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_contact_link_transitions_to_client
    ON ${TABLE_NAME} (tenant, entra_tenant_id, entra_object_id, to_client_id, applied_at DESC)
    WHERE to_client_id IS NOT NULL
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_contact_link_transitions_from_client
    ON ${TABLE_NAME} (tenant, entra_tenant_id, entra_object_id, from_client_id, applied_at DESC)
    WHERE from_client_id IS NOT NULL
  `);

  const queueExists = await knex.schema.hasTable(QUEUE_TABLE_NAME);
  if (queueExists) {
    await truncateStaleCitusLocalHeap(knex, QUEUE_TABLE_NAME);

    const existingIndex = await findRetainedExclusionIndex(knex);
    let hasValidIndex = false;
    if (existingIndex) {
      if (existingIndex.indisvalid === true) {
        hasValidIndex = true;
      } else {
        await knex.raw(`
          DROP INDEX CONCURRENTLY IF EXISTS ${RETAINED_EXCLUSION_INDEX_NAME}
        `);
      }
    }

    if (!hasValidIndex) {
      await knex.raw(`
        CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${RETAINED_EXCLUSION_INDEX_NAME}
        ON ${QUEUE_TABLE_NAME} (tenant, client_id, entra_tenant_id, entra_object_id)
        WHERE status = 'open'
          AND client_id IS NOT NULL
          AND (payload->>'reason') = 'excluded_contact_retained'
      `);
    }

    const verifiedIndex = await findRetainedExclusionIndex(knex);
    if (!verifiedIndex || verifiedIndex.indisvalid !== true) {
      throw new Error(
        `Expected ${RETAINED_EXCLUSION_INDEX_NAME} on public.${QUEUE_TABLE_NAME} to exist and be valid after migration up`
      );
    }
  }

  const dbUserServer = process.env.DB_USER_SERVER;
  if (dbUserServer) {
    const escapedUser = dbUserServer.replace(/"/g, '""');
    await knex.schema.raw(`
      GRANT ALL PRIVILEGES ON TABLE ${TABLE_NAME} TO "${escapedUser}";
    `);
  }
};

exports.down = async function down(knex) {
  const queueExists = await knex.schema.hasTable(QUEUE_TABLE_NAME);
  if (queueExists) {
    await knex.raw(`
      DROP INDEX CONCURRENTLY IF EXISTS ${RETAINED_EXCLUSION_INDEX_NAME}
    `);
  }

  await knex.schema.dropTableIfExists(TABLE_NAME);
};

// CREATE/DROP INDEX CONCURRENTLY and Citus create_distributed_table cannot run in a transaction block.
exports.config = { transaction: false };
