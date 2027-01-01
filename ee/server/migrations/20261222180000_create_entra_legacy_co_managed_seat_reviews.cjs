/**
 * Migration: Create additive Entra legacy co-managed seat manual-review table (EE).
 *
 * Plan: pl-f9418610 ("Shared Microsoft 365 directories across AlgaPSA clients"), Slice S12
 * Features: F038 (Test T016)
 *
 * Adds `entra_legacy_co_managed_seat_reviews` — a tenant-distributed, deduplicated
 * manual-review ledger for live legacy co-managed seat assignments (`contact_id IS NULL`)
 * flagged as unresolved access during Entra lifecycle transitions (`departure`, `transfer`,
 * `exclusion`, `overlap`, `join`, `return`).
 *
 * Legacy rows without a reliable contact link are NEVER revoked, withdrawn, deactivated,
 * or backfilled by email; instead, open review items are persisted here (deduplicated per
 * `(tenant, client_id, entra_tenant_id, entra_object_id, assignment_id)` while `status = 'open'`)
 * and surfaced via `listIncompleteEntraTransitionReconciliations` for S15 without leaking
 * into `entra_contact_reconciliation_queue` or stalling `drainPendingEntraTransitionEffects`.
 */

const TABLE_NAME = 'entra_legacy_co_managed_seat_reviews';
const ASSIGNMENT_STATE_CHECK_NAME = 'chk_entra_legacy_co_managed_seat_reviews_state';
const TRIGGER_KIND_CHECK_NAME = 'chk_entra_legacy_co_managed_seat_reviews_trigger';
const MATCHED_SIGNAL_CHECK_NAME = 'chk_entra_legacy_co_managed_seat_reviews_signal';
const STATUS_CHECK_NAME = 'chk_entra_legacy_co_managed_seat_reviews_status';
const OPEN_DEDUPE_INDEX_NAME = 'ux_entra_legacy_co_managed_seat_reviews_open_dedupe';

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

const ensureCheckConstraint = async (knex, constraintName, checkSql) => {
  const exists = await knex.raw(
    `SELECT 1
     FROM pg_constraint
     WHERE conrelid = 'public.${TABLE_NAME}'::regclass
       AND conname = ?`,
    [constraintName]
  );
  if ((exists.rows?.length ?? 0) === 0) {
    await knex.raw(`
      ALTER TABLE ${TABLE_NAME}
        ADD CONSTRAINT ${constraintName}
        CHECK (${checkSql})
    `);
  }
};

const findOpenDedupeIndex = async (knex) => {
  const result = await knex.raw(
    `SELECT i.indisvalid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.${TABLE_NAME}'::regclass
       AND c.relname = ?`,
    [OPEN_DEDUPE_INDEX_NAME]
  );
  return result.rows?.[0] ?? null;
};

exports.up = async function up(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    await knex.schema.createTable(TABLE_NAME, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('review_id')
        .defaultTo(knex.raw('gen_random_uuid()'))
        .notNullable();

      // Directory, client & Entra identity scope
      table.uuid('managed_tenant_id');
      table.uuid('client_id').notNullable();
      table.text('entra_tenant_id').notNullable();
      table.text('entra_object_id').notNullable();

      // Legacy co-managed assignment snapshot (read-only reference; never auto-mutated)
      table.uuid('assignment_id').notNullable();
      table.uuid('arrangement_id').notNullable();
      table.text('assignment_state').notNullable();
      table.uuid('user_id');
      table.uuid('invitation_id');

      // Lifecycle trigger & transition linkage
      table.text('trigger_kind').notNullable();
      table.uuid('transition_id');
      table.uuid('link_id');
      table.uuid('source_client_id');
      table.uuid('source_contact_name_id');
      table.uuid('destination_client_id');
      table.uuid('destination_contact_name_id');

      // Heuristic match signal (review trigger ONLY — never revocation or backfill authority)
      table.text('matched_email').notNullable();
      table.text('matched_signal').notNullable();
      table.text('entra_display_name');
      table.text('entra_email');
      table.text('entra_user_principal_name');

      // Provenance & structured details for S15
      table.text('snapshot_id');
      table.text('snapshot_revision');
      table.uuid('sync_run_id');
      table.text('status').notNullable().defaultTo('open');
      table.jsonb('payload').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
      table.timestamp('resolved_at', { useTz: true });
      table.uuid('resolved_by');
      table.text('resolution_note');
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'review_id']);
      table.foreign('tenant').references('tenants.tenant').onDelete('CASCADE');
    });
  }

  await ensureCheckConstraint(
    knex,
    ASSIGNMENT_STATE_CHECK_NAME,
    `assignment_state IN ('invited', 'active')`
  );
  await ensureCheckConstraint(
    knex,
    TRIGGER_KIND_CHECK_NAME,
    `trigger_kind IN ('departure', 'transfer', 'exclusion', 'overlap', 'join', 'return')`
  );
  await ensureCheckConstraint(
    knex,
    MATCHED_SIGNAL_CHECK_NAME,
    `matched_signal IN ('user_email', 'invitation_email', 'user_and_invitation_email')`
  );
  await ensureCheckConstraint(
    knex,
    STATUS_CHECK_NAME,
    `status IN ('open', 'resolved', 'dismissed')`
  );

  const inRecovery = await knex.raw('SELECT pg_is_in_recovery() AS in_recovery');
  if (!inRecovery.rows?.[0]?.in_recovery && (await isCitusEnabled(knex))) {
    await ensureDistributedTable(knex, TABLE_NAME);
  }

  await truncateStaleCitusLocalHeap(knex, TABLE_NAME);

  const existingDedupeIndex = await findOpenDedupeIndex(knex);
  let hasValidDedupeIndex = false;
  if (existingDedupeIndex) {
    if (existingDedupeIndex.indisvalid === true) {
      hasValidDedupeIndex = true;
    } else {
      await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${OPEN_DEDUPE_INDEX_NAME}`);
    }
  }

  if (!hasValidDedupeIndex) {
    await knex.raw(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${OPEN_DEDUPE_INDEX_NAME}
      ON ${TABLE_NAME} (tenant, client_id, entra_tenant_id, entra_object_id, assignment_id)
      WHERE status = 'open'
    `);
  }

  const verifiedDedupeIndex = await findOpenDedupeIndex(knex);
  if (!verifiedDedupeIndex || verifiedDedupeIndex.indisvalid !== true) {
    throw new Error(
      `Expected ${OPEN_DEDUPE_INDEX_NAME} on public.${TABLE_NAME} to exist and be valid after migration up`
    );
  }

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_legacy_co_managed_seat_reviews_tenant_status
    ON ${TABLE_NAME} (tenant, status, updated_at DESC)
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_legacy_co_managed_seat_reviews_managed_status
    ON ${TABLE_NAME} (tenant, managed_tenant_id, status, updated_at DESC)
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_legacy_co_managed_seat_reviews_identity
    ON ${TABLE_NAME} (tenant, entra_tenant_id, entra_object_id, status)
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_legacy_co_managed_seat_reviews_transition
    ON ${TABLE_NAME} (tenant, transition_id)
    WHERE transition_id IS NOT NULL
  `);

  const dbUserServer = process.env.DB_USER_SERVER;
  if (dbUserServer) {
    const escapedUser = dbUserServer.replace(/"/g, '""');
    await knex.schema.raw(`
      GRANT ALL PRIVILEGES ON TABLE ${TABLE_NAME} TO "${escapedUser}";
    `);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};

// CREATE/DROP INDEX CONCURRENTLY and Citus create_distributed_table cannot run in a transaction block.
exports.config = { transaction: false };
