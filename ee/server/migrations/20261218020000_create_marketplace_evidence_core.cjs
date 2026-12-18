/**
 * Marketplace evidence core persistence (plan pl-1c2265e9, slice S1, features F002, F003, F004).
 *
 * Dark slice: additive, tenant-scoped EE tables only. No existing catalogue,
 * vendor, contract, or billing table is altered, and zero providers are
 * registered by default.
 *
 * Placement: EE (`ee/server/migrations`) — paid Pro/Enterprise capability.
 *
 * Structural isolation invariants:
 *   - `tenant uuid NOT NULL` is the first column of every PRIMARY KEY, every
 *     UNIQUE constraint/index, and every composite FOREIGN KEY;
 *   - every table is distributed by `tenant` colocated with `tenants` before
 *     composite foreign keys are added;
 *   - every child of a connection carries `connection_id` in its primary key
 *     and composite FKs `(tenant, connection_id, ...)`, so PostgreSQL rejects
 *     both cross-tenant and cross-connection links with SQLSTATE 23503;
 *   - no secret or credential value columns: `credential_secret_refs` stores
 *     opaque tenant-scoped secret reference keys only;
 *   - no ON DELETE CASCADE, no ON DELETE SET NULL, no triggers, no RLS policies.
 */

const { resolve } = require('node:path');
const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require(require.resolve('./utils/citusDistribution.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

// Creation order == dependency order; `down` drops in reverse order.
const CREATION_ORDER = [
  'marketplace_connections',
  'marketplace_sources',
  'marketplace_external_identities',
  'marketplace_observations',
];

const timestamps = (knex, table) => {
  table
    .timestamp('created_at', { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
  table
    .timestamp('updated_at', { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
};

async function fk(knex, table, suffix, columns, referencedTable, referencedColumns) {
  await ensureCompositeFk(knex, {
    table,
    constraint: `${table}_${suffix}`,
    columns,
    referencedTable,
    referencedColumns,
  });
}

async function ensureCheckConstraint(knex, table, constraintName, expression) {
  if (!(await hasConstraint(knex, table, constraintName))) {
    await knex.raw(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraintName} CHECK (${expression})`
    );
  }
}

exports.up = async function up(knex) {
  // ── Connections ──────────────────────────────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_connections'))) {
    await knex.schema.createTable('marketplace_connections', (table) => {
      table.uuid('tenant').notNullable();
      table
        .uuid('connection_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('provider_key').notNullable();
      table.text('contract_version').notNullable();
      table.text('display_name').notNullable();
      table.text('status').notNullable().defaultTo('active');
      // Opaque tenant-scoped secret reference names only (slotKey -> secretRef);
      // actual credential values live in the tenant secret provider.
      table.jsonb('credential_secret_refs').notNullable().defaultTo('{}');
      table.jsonb('config').notNullable().defaultTo('{}');
      table.jsonb('metadata').notNullable().defaultTo('{}');
      table.timestamp('disabled_at', { useTz: true }).nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_connections',
    'marketplace_connections_status_check',
    `status IN ('active', 'disabled', 'error', 'pending_setup')`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_connections_provider_idx
     ON marketplace_connections (tenant, provider_key)`
  );

  // ── Sources / Streams ────────────────────────────────────────────────────
  if (!(await knex.schema.hasTable('marketplace_sources'))) {
    await knex.schema.createTable('marketplace_sources', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('source_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('account_scope').notNullable();
      table.text('provider_namespace').notNullable();
      table.text('reader_kind').notNullable();
      table.text('stream_key').notNullable();
      table.text('feed_mode').notNullable();
      table.text('removal_semantics').notNullable().defaultTo('explicit_only');
      table.text('status').notNullable().defaultTo('active');
      table.jsonb('metadata').notNullable().defaultTo('{}');
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'source_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_sources',
    'marketplace_sources_reader_kind_check',
    `reader_kind IN ('procurement', 'consumption')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_sources',
    'marketplace_sources_feed_mode_check',
    `feed_mode IN ('snapshot', 'delta')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_sources',
    'marketplace_sources_removal_semantics_check',
    `removal_semantics IN ('complete_snapshot_absence', 'explicit_event', 'explicit_only')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_sources',
    'marketplace_sources_status_check',
    `status IN ('active', 'paused', 'disabled', 'error')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_sources_scope_ux
     ON marketplace_sources (tenant, connection_id, account_scope, provider_namespace, reader_kind, stream_key)`
  );

  // ── Scoped External Identities (PRD §2 record families) ──────────────────
  if (!(await knex.schema.hasTable('marketplace_external_identities'))) {
    await knex.schema.createTable('marketplace_external_identities', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('identity_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('account_scope').notNullable();
      table.text('provider_namespace').notNullable();
      table.text('entity_family').notNullable();
      table.text('external_id').notNullable();
      table.text('display_name').nullable();
      table.text('external_parent_id').nullable();
      table.text('status').notNullable().defaultTo('active');
      table.jsonb('term_metadata').notNullable().defaultTo('{}');
      table
        .timestamp('first_observed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table
        .timestamp('last_observed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'identity_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_external_identities',
    'marketplace_external_identities_family_check',
    `entity_family IN ('offer', 'subscription_term', 'pool', 'assignment', 'statement')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_external_identities',
    'marketplace_external_identities_status_check',
    `status IN ('active', 'removed', 'archived')`
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_external_identities_scope_ux
     ON marketplace_external_identities (tenant, connection_id, account_scope, provider_namespace, entity_family, external_id)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_external_identities_family_idx
     ON marketplace_external_identities (tenant, connection_id, entity_family)`
  );

  // ── Observations (dual-time, high-precision, status & completeness) ──────
  if (!(await knex.schema.hasTable('marketplace_observations'))) {
    await knex.schema.createTable('marketplace_observations', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('observation_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('source_id').notNullable();
      table.uuid('identity_id').notNullable();
      table.text('entity_family').notNullable();
      table.text('measure').notNullable();
      // Explicit unit — never implied.
      table.text('unit').notNullable();
      // Exact numeric precision for integer seats, fractional usage, and unit/total monetary values.
      table.specificType('quantity_value', 'numeric(20, 6)').nullable();
      table.specificType('unit_amount', 'numeric(20, 6)').nullable();
      table.specificType('total_amount', 'numeric(20, 6)').nullable();
      // ISO 4217 currency code when monetary; nullable and never defaulted.
      table.specificType('currency_code', 'varchar(3)').nullable();
      // Term and lifecycle metadata.
      table.text('billing_term').nullable();
      table.text('commitment_term').nullable();
      table.timestamp('renewal_at', { useTz: true }).nullable();
      table.timestamp('cancellation_deadline_at', { useTz: true }).nullable();
      // Dual time semantics: effective instant or half-open [effective_start, effective_end)
      // plus explicit date basis, retained separately from observed_at.
      table.timestamp('effective_at', { useTz: true }).nullable();
      table.timestamp('effective_start', { useTz: true }).nullable();
      table.timestamp('effective_end', { useTz: true }).nullable();
      table.text('effective_date_basis').notNullable();
      table.timestamp('observed_at', { useTz: true }).notNullable();
      // Source evidence reference and deduplication keys.
      table.text('source_evidence_ref').notNullable();
      table.text('source_revision').nullable();
      table.text('content_fingerprint').notNullable();
      // Distinct state and completeness semantics.
      table.text('value_status').notNullable();
      table.text('completeness').notNullable();
      table.jsonb('coverage_scope').notNullable().defaultTo('{}');
      table.jsonb('payload_metadata').notNullable().defaultTo('{}');
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.primary(['tenant', 'connection_id', 'observation_id']);
    });
  }
  await ensureCheckConstraint(
    knex,
    'marketplace_observations',
    'marketplace_observations_family_check',
    `entity_family IN ('offer', 'subscription_term', 'pool', 'assignment', 'statement')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_observations',
    'marketplace_observations_currency_check',
    `currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$'`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_observations',
    'marketplace_observations_interval_check',
    `effective_start IS NULL OR effective_end IS NULL OR effective_end > effective_start`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_observations',
    'marketplace_observations_effective_basis_check',
    `effective_date_basis IN ('source_effective', 'first_observed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_observations',
    'marketplace_observations_value_status_check',
    `value_status IN ('present', 'explicit_zero', 'missing', 'unsupported', 'stale', 'removed')`
  );
  await ensureCheckConstraint(
    knex,
    'marketplace_observations',
    'marketplace_observations_completeness_check',
    `completeness IN ('complete', 'partial', 'unknown')`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_observations_identity_time_idx
     ON marketplace_observations (tenant, connection_id, identity_id, measure, observed_at)`
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS marketplace_observations_dedupe_idx
     ON marketplace_observations (tenant, connection_id, source_id, identity_id, measure, content_fingerprint)`
  );

  // ── Citus distribution first, then composite foreign keys ────────────────
  for (const name of CREATION_ORDER) {
    await ensureTenantDistribution(knex, name);
  }

  for (const name of CREATION_ORDER) {
    await ensureCompositeFk(knex, {
      table: name,
      constraint: `${name}_tenant_foreign`,
      columns: ['tenant'],
      referencedTable: 'tenants',
      referencedColumns: ['tenant'],
    });
  }

  await fk(
    knex,
    'marketplace_sources',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );

  await fk(
    knex,
    'marketplace_external_identities',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );

  await fk(
    knex,
    'marketplace_observations',
    'connection_fk',
    ['tenant', 'connection_id'],
    'marketplace_connections',
    ['tenant', 'connection_id']
  );
  await fk(
    knex,
    'marketplace_observations',
    'source_fk',
    ['tenant', 'connection_id', 'source_id'],
    'marketplace_sources',
    ['tenant', 'connection_id', 'source_id']
  );
  await fk(
    knex,
    'marketplace_observations',
    'identity_fk',
    ['tenant', 'connection_id', 'identity_id'],
    'marketplace_external_identities',
    ['tenant', 'connection_id', 'identity_id']
  );
};

exports.down = async function down(knex) {
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
