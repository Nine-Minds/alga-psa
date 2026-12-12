/**
 * AlgaPay local persistence (plan pl-9b55ce36, slice S2, feature F002).
 *
 * Dark slice: additive, tenant-scoped tables only. Nothing in production reads or
 * writes them yet. No existing invoice, payment or payment-provider table is altered.
 *
 * Placement: CE (`server/migrations`) because the AlgaPay integration is shared by
 * Essentials and Pro (PRD "Add shared migrations in the base tree").
 *
 * Key design (non-negotiable):
 *   - every primary key starts with `tenant`;
 *   - every unique key and foreign key includes `tenant`;
 *   - every child of a connection carries `connection_id` in its primary key, and
 *     every FK to another connection child is `(tenant, connection_id, <id>)`, so a
 *     row can never point at another tenant's or another connection's parent;
 *   - FKs to existing tables are `(tenant, <id>)` (invoices);
 *   - no secret or credential columns. Credentials live in the installation secret
 *     store; these rows hold opaque references and non-secret metadata only;
 *   - no ON DELETE CASCADE / SET NULL: financial and audit history is never deleted
 *     implicitly (Citus also does not support SET NULL on distributed FKs);
 *   - no triggers (rejected on distributed tables).
 *
 * Citus: `create_distributed_table` cannot run in a transaction block, hence
 * `transaction: false`. Tables are distributed first (colocated with `tenants`),
 * then foreign keys are added via ensureCompositeFk. Every step is retry-safe.
 */

const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require('./utils/citusDistribution.cjs');

const T = {
  connections: 'algapay_connections',
  mappings: 'algapay_merchant_mappings',
  delegations: 'algapay_invoice_delegations',
  outbox: 'algapay_command_outbox',
  inbox: 'algapay_event_inbox',
  cursors: 'algapay_event_cursors',
  deliveries: 'algapay_delivery_records',
  reservations: 'algapay_attempt_reservations',
  transactions: 'algapay_transaction_identities',
  allocations: 'algapay_allocation_identities',
};

// Creation order == dependency order; drop uses the reverse.
const CREATION_ORDER = [
  T.connections,
  T.mappings,
  T.delegations,
  T.outbox,
  T.inbox,
  T.cursors,
  T.deliveries,
  T.reservations,
  T.transactions,
  T.allocations,
];

const CONNECTION_STATUSES = [
  'pending_authorization',
  'pending_requirements',
  'ready',
  'restricted',
  'offline',
  'disconnected',
];

async function addCheck(knex, table, name, expr) {
  if (!(await hasConstraint(knex, table, name))) {
    await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
  }
}

const timestamps = (knex, table) => {
  table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
};

async function createIfMissing(knex, name, build) {
  if (!(await knex.schema.hasTable(name))) {
    await knex.schema.createTable(name, build);
  }
}

async function fk(knex, table, suffix, columns, referencedTable, referencedColumns) {
  await ensureCompositeFk(knex, {
    table,
    constraint: `${table}_${suffix}`,
    columns,
    referencedTable,
    referencedColumns,
  });
}

exports.up = async function up(knex) {
  // ── Connection ────────────────────────────────────────────────────────────
  await createIfMissing(knex, T.connections, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    // Opaque references only; the installation secret store holds the credentials.
    table.text('installation_ref').notNullable();
    table.text('tenant_ref').notNullable();
    table.text('status').notNullable().defaultTo('pending_authorization');
    table.text('health').notNullable().defaultTo('unknown');
    table.text('terms_ref').nullable();
    table.jsonb('grants').notNullable().defaultTo('{}');
    table.jsonb('capabilities').notNullable().defaultTo('{}');
    table.timestamp('last_sync_at', { useTz: true }).nullable();
    table.timestamp('revoked_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id']);
  });
  await addCheck(
    knex,
    T.connections,
    'algapay_connections_status_check',
    `status IN (${CONNECTION_STATUSES.map((s) => `'${s}'`).join(', ')})`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_connections_installation_idx ON ${T.connections} (tenant, installation_ref)`,
  );

  // ── Merchant mapping (writer generation rotates on transfer) ─────────────
  await createIfMissing(knex, T.mappings, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.uuid('mapping_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    table.text('merchant_ref').notNullable();
    table.text('provider').notNullable();
    table.boolean('is_default').notNullable().defaultTo(false);
    table.integer('writer_generation').notNullable().defaultTo(1);
    table.text('status').notNullable().defaultTo('active');
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'mapping_id']);
  });
  await addCheck(knex, T.mappings, 'algapay_merchant_mappings_generation_check', 'writer_generation > 0');
  await addCheck(
    knex,
    T.mappings,
    'algapay_merchant_mappings_status_check',
    `status IN ('active', 'transferring', 'retired')`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_merchant_mappings_merchant_ux
     ON ${T.mappings} (tenant, connection_id, merchant_ref, provider)`,
  );
  // One default merchant per tenant (the UI starts with a single default).
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_merchant_mappings_default_ux
     ON ${T.mappings} (tenant) WHERE is_default AND status = 'active'`,
  );

  // ── Per-invoice delegation state ─────────────────────────────────────────
  await createIfMissing(knex, T.delegations, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.uuid('delegation_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('invoice_id').notNullable();
    table.uuid('mapping_id').notNullable();
    // Pinned at delegation time; switching the default never rewrites these.
    table.text('merchant_ref').notNullable();
    table.text('provider').notNullable();
    table.integer('revision').notNullable().defaultTo(1);
    table.text('state').notNullable().defaultTo('pending');
    table.text('remote_request_id').nullable();
    table.timestamp('authority_expires_at', { useTz: true }).nullable();
    table.integer('writer_generation').notNullable().defaultTo(1);
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'delegation_id']);
  });
  await addCheck(knex, T.delegations, 'algapay_invoice_delegations_revision_check', 'revision > 0');
  await addCheck(knex, T.delegations, 'algapay_invoice_delegations_generation_check', 'writer_generation > 0');
  // One delegation per invoice: the owner is pinned for the invoice's lifetime.
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_invoice_delegations_invoice_ux
     ON ${T.delegations} (tenant, invoice_id)`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_invoice_delegations_remote_ux
     ON ${T.delegations} (tenant, connection_id, remote_request_id) WHERE remote_request_id IS NOT NULL`,
  );

  // ── Command outbox ───────────────────────────────────────────────────────
  await createIfMissing(knex, T.outbox, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.uuid('command_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('delegation_id').nullable();
    table.text('operation').notNullable();
    table.text('idempotency_key').notNullable();
    table.jsonb('payload').notNullable().defaultTo('{}');
    table.text('status').notNullable().defaultTo('pending');
    table.integer('attempt_count').notNullable().defaultTo(0);
    table.timestamp('next_attempt_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.text('last_error_code').nullable();
    table.timestamp('completed_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'command_id']);
  });
  await addCheck(
    knex,
    T.outbox,
    'algapay_command_outbox_status_check',
    `status IN ('pending', 'in_flight', 'succeeded', 'failed', 'cancelled')`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_command_outbox_idempotency_ux
     ON ${T.outbox} (tenant, connection_id, idempotency_key)`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_command_outbox_due_idx
     ON ${T.outbox} (tenant, connection_id, next_attempt_at) WHERE status IN ('pending', 'in_flight')`,
  );

  // ── Event inbox + per-connection cursor ──────────────────────────────────
  await createIfMissing(knex, T.inbox, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.text('event_id').notNullable();
    table.bigInteger('sequence').notNullable();
    table.integer('schema_version').notNullable();
    table.text('event_type').notNullable();
    table.text('external_reference').nullable();
    table.text('request_id').nullable();
    table.integer('request_revision').nullable();
    table.timestamp('occurred_at', { useTz: true }).notNullable();
    table.jsonb('payload').notNullable().defaultTo('{}');
    table.text('status').notNullable().defaultTo('received');
    table.timestamp('received_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('applied_at', { useTz: true }).nullable();
    // A deduplicated event is one row per (tenant, connection, event id).
    table.primary(['tenant', 'connection_id', 'event_id']);
  });
  await addCheck(
    knex,
    T.inbox,
    'algapay_event_inbox_status_check',
    `status IN ('received', 'applied', 'quarantined', 'ignored')`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_event_inbox_sequence_ux
     ON ${T.inbox} (tenant, connection_id, sequence)`,
  );

  await createIfMissing(knex, T.cursors, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.text('cursor').nullable();
    table.bigInteger('last_sequence').notNullable().defaultTo(0);
    table.timestamp('last_polled_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id']);
  });

  // ── Delivery records: exactly one owner per communication ───────────────
  await createIfMissing(knex, T.deliveries, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.uuid('delivery_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('delegation_id').notNullable();
    // 'original' | 'revision:<n>' | 'reminder:<n>' | 'receipt:<transaction id>'
    table.text('communication_key').notNullable();
    table.text('communication_kind').notNullable();
    table.text('owner').notNullable();
    // Stable per intentional send; a resend updates it, a retry reuses it.
    table.text('send_reference').notNullable();
    table.integer('resend_count').notNullable().defaultTo(0);
    table.text('status').notNullable().defaultTo('pending');
    table.timestamp('acknowledged_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'delivery_id']);
  });
  await addCheck(
    knex,
    T.deliveries,
    'algapay_delivery_records_kind_check',
    `communication_kind IN ('original', 'revision', 'reminder', 'receipt')`,
  );
  await addCheck(knex, T.deliveries, 'algapay_delivery_records_owner_check', `owner IN ('psa', 'algapay')`);
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_delivery_records_owner_ux
     ON ${T.deliveries} (tenant, connection_id, delegation_id, communication_key)`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_delivery_records_send_ref_ux
     ON ${T.deliveries} (tenant, connection_id, send_reference)`,
  );

  // ── Attempt reservations ─────────────────────────────────────────────────
  await createIfMissing(knex, T.reservations, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.uuid('reservation_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('delegation_id').notNullable();
    table.text('attempt_ref').notNullable();
    table.integer('revision').notNullable();
    table.bigInteger('amount_minor').notNullable();
    table.text('currency_code').notNullable();
    table.text('status').notNullable().defaultTo('reserved');
    table.timestamp('expires_at', { useTz: true }).notNullable();
    table.timestamp('resolved_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'reservation_id']);
  });
  await addCheck(knex, T.reservations, 'algapay_attempt_reservations_amount_check', 'amount_minor > 0');
  await addCheck(
    knex,
    T.reservations,
    'algapay_attempt_reservations_status_check',
    `status IN ('reserved', 'confirmed', 'resolved', 'released', 'expired')`,
  );
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_attempt_reservations_attempt_ux
     ON ${T.reservations} (tenant, connection_id, attempt_ref)`,
  );
  // One active collection attempt per delegated request.
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_attempt_reservations_active_ux
     ON ${T.reservations} (tenant, connection_id, delegation_id) WHERE status IN ('reserved', 'confirmed')`,
  );

  // ── Transaction + allocation identity mappings ──────────────────────────
  await createIfMissing(knex, T.transactions, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.text('transaction_id').notNullable();
    table.uuid('delegation_id').nullable();
    table.text('original_transaction_id').nullable();
    table.text('transaction_kind').notNullable();
    table.bigInteger('amount_minor').notNullable();
    table.text('currency_code').notNullable();
    table.text('first_event_id').nullable();
    table.timestamp('applied_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'transaction_id']);
  });

  await createIfMissing(knex, T.allocations, (table) => {
    table.uuid('tenant').notNullable();
    table.uuid('connection_id').notNullable();
    table.text('allocation_id').notNullable();
    table.text('transaction_id').notNullable();
    table.uuid('invoice_id').notNullable();
    table.bigInteger('amount_minor').notNullable();
    table.text('currency_code').notNullable();
    table.timestamp('applied_at', { useTz: true }).nullable();
    timestamps(knex, table);
    table.primary(['tenant', 'connection_id', 'allocation_id']);
  });

  // ── Distribution first, then foreign keys ───────────────────────────────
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

  await fk(knex, T.mappings, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);

  await fk(knex, T.delegations, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.delegations, 'mapping_fk', ['tenant', 'connection_id', 'mapping_id'], T.mappings, ['tenant', 'connection_id', 'mapping_id']);
  await fk(knex, T.delegations, 'invoice_fk', ['tenant', 'invoice_id'], 'invoices', ['tenant', 'invoice_id']);

  await fk(knex, T.outbox, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.outbox, 'delegation_fk', ['tenant', 'connection_id', 'delegation_id'], T.delegations, ['tenant', 'connection_id', 'delegation_id']);

  await fk(knex, T.inbox, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.cursors, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);

  await fk(knex, T.deliveries, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.deliveries, 'delegation_fk', ['tenant', 'connection_id', 'delegation_id'], T.delegations, ['tenant', 'connection_id', 'delegation_id']);

  await fk(knex, T.reservations, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.reservations, 'delegation_fk', ['tenant', 'connection_id', 'delegation_id'], T.delegations, ['tenant', 'connection_id', 'delegation_id']);

  await fk(knex, T.transactions, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.transactions, 'delegation_fk', ['tenant', 'connection_id', 'delegation_id'], T.delegations, ['tenant', 'connection_id', 'delegation_id']);
  await fk(knex, T.transactions, 'original_fk', ['tenant', 'connection_id', 'original_transaction_id'], T.transactions, ['tenant', 'connection_id', 'transaction_id']);
  await fk(knex, T.transactions, 'event_fk', ['tenant', 'connection_id', 'first_event_id'], T.inbox, ['tenant', 'connection_id', 'event_id']);

  await fk(knex, T.allocations, 'connection_fk', ['tenant', 'connection_id'], T.connections, ['tenant', 'connection_id']);
  await fk(knex, T.allocations, 'transaction_fk', ['tenant', 'connection_id', 'transaction_id'], T.transactions, ['tenant', 'connection_id', 'transaction_id']);
  await fk(knex, T.allocations, 'invoice_fk', ['tenant', 'invoice_id'], 'invoices', ['tenant', 'invoice_id']);
};

exports.down = async function down(knex) {
  // Drops only what `up` created, children before parents.
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
