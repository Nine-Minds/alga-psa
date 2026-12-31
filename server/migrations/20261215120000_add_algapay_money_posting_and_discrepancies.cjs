'use strict';

/**
 * AlgaPay money posting, fee ledger, payouts, disputes, and durable reconciliation
 * discrepancy queue (plan pl-9b55ce36, slice S11, feature F011).
 *
 * Placement: CE (`server/migrations`) because AlgaPay is shared by Essentials (CE) and Pro (EE).
 *
 * Key design (matching S2 Citus & tenant-table invariants):
 *   - every primary key starts with `tenant`;
 *   - every connection child PK starts with `(tenant, connection_id, ...)`;
 *   - every unique index and foreign key includes `tenant`;
 *   - `ensureTenantDistribution` runs BEFORE `ensureCompositeFk`;
 *   - no `ON DELETE CASCADE` / `SET NULL`, no triggers, retry-safe `hasTable`/`hasColumn`/`hasConstraint`;
 *   - no secrets or payer PII columns;
 *   - additive nullable columns without defaults on existing AlgaPay identity tables
 *     (`algapay_transaction_identities.metadata`, `algapay_allocation_identities.alga_payment_id`)
 *     are metadata-only and propagate safely on Citus.
 */

const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require('./utils/citusDistribution.cjs');

// Creation order == dependency order; drop uses reverse.
const CREATION_ORDER = [
  'algapay_fee_records',
  'algapay_payouts',
  'algapay_disputes',
  'algapay_reconciliation_discrepancies',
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

async function fk(
  knex,
  table,
  suffix,
  columns,
  referencedTable,
  referencedColumns,
) {
  await ensureCompositeFk(knex, {
    table,
    constraint: `${table}_${suffix}`,
    columns,
    referencedTable,
    referencedColumns,
  });
}

exports.up = async function up(knex) {
  // ── Additive metadata / AR link columns on S2 identity tables ────────────
  if (await knex.schema.hasTable('algapay_transaction_identities')) {
    if (!(await knex.schema.hasColumn('algapay_transaction_identities', 'metadata'))) {
      await knex.raw('ALTER TABLE algapay_transaction_identities ADD COLUMN metadata jsonb');
    }
  }

  if (await knex.schema.hasTable('algapay_allocation_identities')) {
    if (!(await knex.schema.hasColumn('algapay_allocation_identities', 'alga_payment_id'))) {
      await knex.raw('ALTER TABLE algapay_allocation_identities ADD COLUMN alga_payment_id uuid');
    }
  }

  // ── Separate fee ledger (processing, return, dispute, payout fees) ───────
  if (!(await knex.schema.hasTable('algapay_fee_records'))) {
    await knex.schema.createTable('algapay_fee_records', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('fee_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('transaction_id').notNullable();
      table.text('original_transaction_id').nullable();
      table.text('fee_kind').notNullable();
      table.uuid('invoice_id').nullable();
      table.uuid('delegation_id').nullable();
      table.bigInteger('amount_minor').notNullable();
      table.text('currency_code').notNullable();
      table.text('method').nullable();
      table.timestamp('occurred_at', { useTz: true }).notNullable();
      table.text('source_event_id').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'fee_id']);
    });
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_fee_records',
      'algapay_fee_records_kind_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_fee_records ADD CONSTRAINT algapay_fee_records_kind_check CHECK (fee_kind IN ('processing', 'return', 'dispute', 'payout'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_fee_records',
      'algapay_fee_records_amount_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_fee_records ADD CONSTRAINT algapay_fee_records_amount_check CHECK (amount_minor >= 0)`,
    );
  }
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_fee_records_txn_kind_ux
     ON algapay_fee_records (tenant, connection_id, transaction_id, fee_kind)`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_fee_records_invoice_idx
     ON algapay_fee_records (tenant, invoice_id) WHERE invoice_id IS NOT NULL`,
  );

  // ── Payout records ───────────────────────────────────────────────────────
  if (!(await knex.schema.hasTable('algapay_payouts'))) {
    await knex.schema.createTable('algapay_payouts', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table.text('payout_id').notNullable();
      table.text('status').notNullable();
      table.text('currency_code').notNullable();
      table.bigInteger('gross_amount_minor').notNullable();
      table.bigInteger('fee_amount_minor').notNullable();
      table.bigInteger('net_amount_minor').notNullable();
      table.jsonb('payment_ids').notNullable().defaultTo('[]');
      table.jsonb('transaction_ids').notNullable().defaultTo('[]');
      table.text('arrival_date').notNullable();
      table.timestamp('paid_at', { useTz: true }).nullable();
      table.text('failure_reason').nullable();
      table.text('last_event_id').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'payout_id']);
    });
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_payouts',
      'algapay_payouts_status_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_payouts ADD CONSTRAINT algapay_payouts_status_check CHECK (status IN ('pending', 'in_transit', 'paid', 'failed', 'canceled'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_payouts',
      'algapay_payouts_gross_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_payouts ADD CONSTRAINT algapay_payouts_gross_check CHECK (gross_amount_minor >= 0 AND fee_amount_minor >= 0)`,
    );
  }

  // ── Dispute status tracking ──────────────────────────────────────────────
  if (!(await knex.schema.hasTable('algapay_disputes'))) {
    await knex.schema.createTable('algapay_disputes', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table.text('dispute_id').notNullable();
      table.text('payment_id').notNullable();
      table.text('transaction_id').notNullable();
      table.text('allocation_id').notNullable();
      table.text('original_transaction_id').notNullable();
      table.uuid('delegation_id').nullable();
      table.uuid('invoice_id').nullable();
      table.text('status').notNullable();
      table.bigInteger('amount_minor').notNullable();
      table.text('currency_code').notNullable();
      table.text('reason').notNullable();
      table.timestamp('evidence_due_by', { useTz: true }).nullable();
      table.timestamp('opened_at', { useTz: true }).nullable();
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolution_transaction_id').nullable();
      table.text('resolution_allocation_id').nullable();
      table.text('last_event_id').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'dispute_id']);
    });
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_disputes',
      'algapay_disputes_status_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_disputes ADD CONSTRAINT algapay_disputes_status_check CHECK (status IN ('opened', 'won', 'lost'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_disputes',
      'algapay_disputes_amount_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_disputes ADD CONSTRAINT algapay_disputes_amount_check CHECK (amount_minor > 0)`,
    );
  }
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_disputes_invoice_idx
     ON algapay_disputes (tenant, invoice_id) WHERE invoice_id IS NOT NULL`,
  );

  // ── Durable reconciliation discrepancy & review queue ────────────────────
  if (!(await knex.schema.hasTable('algapay_reconciliation_discrepancies'))) {
    await knex.schema.createTable('algapay_reconciliation_discrepancies', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable();
      table
        .uuid('discrepancy_id')
        .notNullable()
        .defaultTo(knex.raw('gen_random_uuid()'));
      table.text('dedupe_key').notNullable();
      table.text('status').notNullable().defaultTo('open');
      table.text('conflict_kind').notNullable();
      table.uuid('delegation_id').nullable();
      table.uuid('invoice_id').nullable();
      table.text('event_id').nullable();
      table.text('transaction_id').nullable();
      table.text('allocation_id').nullable();
      table.text('original_transaction_id').nullable();
      table.bigInteger('expected_amount_minor').nullable();
      table.bigInteger('actual_amount_minor').nullable();
      table.text('expected_currency').nullable();
      table.text('actual_currency').nullable();
      table.text('detail').notNullable();
      table.jsonb('history').notNullable().defaultTo('[]');
      table.timestamp('resolved_at', { useTz: true }).nullable();
      table.text('resolved_by').nullable();
      timestamps(knex, table);
      table.primary(['tenant', 'connection_id', 'discrepancy_id']);
    });
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_reconciliation_discrepancies',
      'algapay_reconciliation_discrepancies_status_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_reconciliation_discrepancies ADD CONSTRAINT algapay_reconciliation_discrepancies_status_check CHECK (status IN ('open', 'resolved'))`,
    );
  }
  if (
    !(await hasConstraint(
      knex,
      'algapay_reconciliation_discrepancies',
      'algapay_reconciliation_discrepancies_kind_check',
    ))
  ) {
    await knex.raw(
      `ALTER TABLE algapay_reconciliation_discrepancies ADD CONSTRAINT algapay_reconciliation_discrepancies_kind_check CHECK (conflict_kind IN ('currency', 'identity', 'balance', 'overpayment', 'non_payable_invoice', 'reversal_mismatch', 'payout_failed', 'dispute_opened', 'other'))`,
    );
  }
  await knex.raw(
    `CREATE UNIQUE INDEX IF NOT EXISTS algapay_reconciliation_discrepancies_dedupe_ux
     ON algapay_reconciliation_discrepancies (tenant, connection_id, dedupe_key)`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS algapay_reconciliation_discrepancies_status_idx
     ON algapay_reconciliation_discrepancies (tenant, connection_id, status)`,
  );

  // ── Distribution first, then composite FKs ───────────────────────────────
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
    'algapay_fee_records',
    'connection_fk',
    ['tenant', 'connection_id'],
    'algapay_connections',
    ['tenant', 'connection_id'],
  );
  await fk(
    knex,
    'algapay_fee_records',
    'delegation_fk',
    ['tenant', 'connection_id', 'delegation_id'],
    'algapay_invoice_delegations',
    ['tenant', 'connection_id', 'delegation_id'],
  );
  await fk(
    knex,
    'algapay_fee_records',
    'invoice_fk',
    ['tenant', 'invoice_id'],
    'invoices',
    ['tenant', 'invoice_id'],
  );

  await fk(
    knex,
    'algapay_payouts',
    'connection_fk',
    ['tenant', 'connection_id'],
    'algapay_connections',
    ['tenant', 'connection_id'],
  );

  await fk(
    knex,
    'algapay_disputes',
    'connection_fk',
    ['tenant', 'connection_id'],
    'algapay_connections',
    ['tenant', 'connection_id'],
  );
  await fk(
    knex,
    'algapay_disputes',
    'delegation_fk',
    ['tenant', 'connection_id', 'delegation_id'],
    'algapay_invoice_delegations',
    ['tenant', 'connection_id', 'delegation_id'],
  );
  await fk(
    knex,
    'algapay_disputes',
    'invoice_fk',
    ['tenant', 'invoice_id'],
    'invoices',
    ['tenant', 'invoice_id'],
  );

  await fk(
    knex,
    'algapay_reconciliation_discrepancies',
    'connection_fk',
    ['tenant', 'connection_id'],
    'algapay_connections',
    ['tenant', 'connection_id'],
  );
  await fk(
    knex,
    'algapay_reconciliation_discrepancies',
    'delegation_fk',
    ['tenant', 'connection_id', 'delegation_id'],
    'algapay_invoice_delegations',
    ['tenant', 'connection_id', 'delegation_id'],
  );
  await fk(
    knex,
    'algapay_reconciliation_discrepancies',
    'invoice_fk',
    ['tenant', 'invoice_id'],
    'invoices',
    ['tenant', 'invoice_id'],
  );
};

exports.down = async function down(knex) {
  for (const name of [...CREATION_ORDER].reverse()) {
    await knex.schema.dropTableIfExists(name);
  }
  if (await knex.schema.hasTable('algapay_allocation_identities')) {
    if (await knex.schema.hasColumn('algapay_allocation_identities', 'alga_payment_id')) {
      await knex.raw('ALTER TABLE algapay_allocation_identities DROP COLUMN alga_payment_id');
    }
  }
  if (await knex.schema.hasTable('algapay_transaction_identities')) {
    if (await knex.schema.hasColumn('algapay_transaction_identities', 'metadata')) {
      await knex.raw('ALTER TABLE algapay_transaction_identities DROP COLUMN metadata');
    }
  }
};

exports.config = { transaction: false };
