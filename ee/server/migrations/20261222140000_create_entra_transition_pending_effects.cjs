/**
 * Migration: Create additive Entra transition pending-effects ledger table (EE).
 *
 * Plan: pl-f9418610 ("Shared Microsoft 365 directories across AlgaPSA clients"), Slice S8
 * Features: F031
 *
 * Adds `entra_transition_pending_effects` — a tenant-distributed, deduplicated
 * pending-work ledger written atomically with lifecycle transitions so cross-boundary
 * side effects (portal access revocation/provisioning in S10, co-managed seat
 * withdrawal/revocation in S11) execute strictly block-before-enable, retry
 * idempotently without re-running completed effects, and surface incomplete
 * reconciliations for operator visibility (S15).
 */

const TABLE_NAME = 'entra_transition_pending_effects';
const KIND_CHECK_CONSTRAINT_NAME = 'chk_entra_transition_pending_effects_kind';
const PHASE_CHECK_CONSTRAINT_NAME = 'chk_entra_transition_pending_effects_phase';
const STATUS_CHECK_CONSTRAINT_NAME = 'chk_entra_transition_pending_effects_status';
const DEDUPE_INDEX_NAME = 'ux_entra_transition_pending_effects_dedupe';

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

const findDedupeIndex = async (knex) => {
  const result = await knex.raw(
    `SELECT i.indisvalid
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.${TABLE_NAME}'::regclass
       AND c.relname = ?`,
    [DEDUPE_INDEX_NAME]
  );
  return result.rows?.[0] ?? null;
};

exports.up = async function up(knex) {
  const tableExists = await knex.schema.hasTable(TABLE_NAME);
  if (!tableExists) {
    await knex.schema.createTable(TABLE_NAME, (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('effect_id')
        .defaultTo(knex.raw('gen_random_uuid()'))
        .notNullable();

      // Identity & transition linkage
      table.uuid('transition_id');
      table.uuid('link_id');
      table.uuid('managed_tenant_id');
      table.text('entra_tenant_id').notNullable();
      table.text('entra_object_id').notNullable();
      table.text('transition_kind').notNullable();

      // Effect routing & ordering
      table.text('effect_type').notNullable();
      table.text('phase').notNullable();
      table.text('dedupe_key').notNullable();

      // Scope for handlers & S15 display
      table.uuid('source_client_id');
      table.uuid('source_contact_name_id');
      table.uuid('source_mapping_id');
      table.uuid('destination_client_id');
      table.uuid('destination_contact_name_id');
      table.uuid('destination_mapping_id');

      // Provenance & payload
      table.jsonb('payload').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
      table.text('snapshot_id');
      table.text('snapshot_revision');
      table.uuid('sync_run_id');

      // Retry & lifecycle state
      table.text('status').notNullable().defaultTo('pending');
      table.integer('attempt_count').notNullable().defaultTo(0);
      table.integer('max_attempts').notNullable().defaultTo(5);
      table.timestamp('next_attempt_at', { useTz: true });
      table.timestamp('last_attempted_at', { useTz: true });
      table.timestamp('completed_at', { useTz: true });
      table.text('last_error');
      table.text('last_error_code');
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'effect_id']);
      table.foreign('tenant').references('tenants.tenant').onDelete('CASCADE');
    });
  }

  await ensureCheckConstraint(
    knex,
    KIND_CHECK_CONSTRAINT_NAME,
    `transition_kind IN ('join', 'same_owner', 'transfer', 'exclusion', 'departure', 'return')`
  );
  await ensureCheckConstraint(
    knex,
    PHASE_CHECK_CONSTRAINT_NAME,
    `phase IN ('block', 'enable')`
  );
  await ensureCheckConstraint(
    knex,
    STATUS_CHECK_CONSTRAINT_NAME,
    `status IN ('pending', 'in_progress', 'completed', 'failed', 'cancelled')`
  );

  const inRecovery = await knex.raw('SELECT pg_is_in_recovery() AS in_recovery');
  if (!inRecovery.rows?.[0]?.in_recovery && (await isCitusEnabled(knex))) {
    await ensureDistributedTable(knex, TABLE_NAME);
  }

  await truncateStaleCitusLocalHeap(knex, TABLE_NAME);

  const existingDedupeIndex = await findDedupeIndex(knex);
  let hasValidDedupeIndex = false;
  if (existingDedupeIndex) {
    if (existingDedupeIndex.indisvalid === true) {
      hasValidDedupeIndex = true;
    } else {
      await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${DEDUPE_INDEX_NAME}`);
    }
  }

  if (!hasValidDedupeIndex) {
    await knex.raw(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${DEDUPE_INDEX_NAME}
      ON ${TABLE_NAME} (tenant, dedupe_key)
    `);
  }

  const verifiedDedupeIndex = await findDedupeIndex(knex);
  if (!verifiedDedupeIndex || verifiedDedupeIndex.indisvalid !== true) {
    throw new Error(
      `Expected ${DEDUPE_INDEX_NAME} on public.${TABLE_NAME} to exist and be valid after migration up`
    );
  }

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_transition_pending_effects_identity
    ON ${TABLE_NAME} (tenant, entra_tenant_id, entra_object_id, status, phase, created_at)
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_transition_pending_effects_managed_status
    ON ${TABLE_NAME} (tenant, managed_tenant_id, status, created_at DESC)
  `);

  await knex.schema.raw(`
    CREATE INDEX IF NOT EXISTS idx_entra_transition_pending_effects_transition
    ON ${TABLE_NAME} (tenant, transition_id, phase, created_at)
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
