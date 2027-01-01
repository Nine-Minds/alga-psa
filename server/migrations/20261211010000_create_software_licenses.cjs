/**
 * Software licenses table (plan 2026-11-09-asset-checkout-parity, FR-F F1 / S14).
 *
 * Dark slice: creates `software_licenses` with tenant distribution and composite
 * foreign keys. No product-key column is added here — product keys are stored
 * through the tenant secret provider in S15. No triggers are added because Citus
 * rejects triggers on distributed tables.
 *
 * Placement: CE (`server/migrations`), alongside `checkouts` (`20261206120000`)
 * and `software_catalog`.
 *
 * Foreign keys:
 *   - (tenant, client_id) -> clients(tenant, client_id) ON DELETE CASCADE:
 *     matches `checkouts_client_fk` so existing `deleteClient` paths on main are
 *     not blocked while S14 is dark.
 *   - (tenant, software_id) -> software_catalog(tenant, software_id): no
 *     ON DELETE SET NULL (unsupported on Citus).
 *   - (tenant, vendor_id) -> vendors(tenant, vendor_id): no ON DELETE SET NULL
 *     (unsupported on Citus).
 *
 * Citus: `create_distributed_table` cannot run inside a transaction block, hence
 * `exports.config = { transaction: false }`. Every DDL step is guarded for
 * idempotency.
 */

const {
  ensureTenantDistribution,
  ensureCompositeFk,
  hasConstraint,
} = require('./utils/citusDistribution.cjs');

const TABLE = 'software_licenses';

async function addCheck(knex, table, name, expr) {
  if (!(await hasConstraint(knex, table, name))) {
    await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable().references('tenant').inTable('tenants');
      table.uuid('license_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('name').notNullable();
      table.uuid('client_id').nullable();
      table.uuid('software_id').nullable();
      table.text('manufacturer').nullable();
      table.uuid('vendor_id').nullable();
      table.integer('seats').notNullable().defaultTo(1);
      table.text('licensed_to_name').nullable();
      table.text('licensed_to_email').nullable();
      table.timestamp('purchase_date', { useTz: true }).nullable();
      table.bigInteger('purchase_cost').nullable();
      table.text('purchase_cost_currency').nullable();
      table.text('order_number').nullable();
      table.timestamp('expiration_date', { useTz: true }).nullable();
      table.timestamp('termination_date', { useTz: true }).nullable();
      table.text('notes').nullable();
      table.boolean('reassignable').notNullable().defaultTo(true);
      table.boolean('requires_acceptance').notNullable().defaultTo(false);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'license_id']);
    });
  }

  await addCheck(knex, TABLE, 'software_licenses_seats_check', 'seats > 0');
  await addCheck(
    knex,
    TABLE,
    'software_licenses_purchase_cost_check',
    'purchase_cost IS NULL OR purchase_cost >= 0',
  );

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_software_licenses_client
    ON ${TABLE} (tenant, client_id)
    WHERE client_id IS NOT NULL
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_software_licenses_software
    ON ${TABLE} (tenant, software_id)
    WHERE software_id IS NOT NULL
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_software_licenses_vendor
    ON ${TABLE} (tenant, vendor_id)
    WHERE vendor_id IS NOT NULL
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_software_licenses_expiration
    ON ${TABLE} (tenant, expiration_date)
    WHERE expiration_date IS NOT NULL
  `);

  await ensureTenantDistribution(knex, TABLE);

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: 'software_licenses_client_fk',
    columns: ['tenant', 'client_id'],
    referencedTable: 'clients',
    referencedColumns: ['tenant', 'client_id'],
    onDelete: 'CASCADE',
  });

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: 'software_licenses_software_fk',
    columns: ['tenant', 'software_id'],
    referencedTable: 'software_catalog',
    referencedColumns: ['tenant', 'software_id'],
  });

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: 'software_licenses_vendor_fk',
    columns: ['tenant', 'vendor_id'],
    referencedTable: 'vendors',
    referencedColumns: ['tenant', 'vendor_id'],
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
