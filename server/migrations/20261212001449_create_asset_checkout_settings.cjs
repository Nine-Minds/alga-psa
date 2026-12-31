'use strict';

/**
 * Tenant-level asset checkout settings (plan 2026-11-09-asset-checkout-parity, F016).
 *
 * Placement: CE (`server/migrations`), alongside `checkouts` and `software_licenses`.
 *
 * Defaults:
 * - New tenants (rows inserted after this migration, or read-only defaults when no row
 *   exists yet): `email_holders_on_checkout = true`, `email_holders_on_checkin = true`,
 *   `default_requires_acceptance = false`, `notify_effective_holder = false`,
 *   `default_checkout_period_days = null`, `reminder_lead_days = 3`,
 *   `agreement_text = ''`, `agreement_version = 1`.
 * - Existing tenants (backfilled in `up()`): `email_holders_on_checkout = false`,
 *   `email_holders_on_checkin = false`, `default_requires_acceptance = false`,
 *   `notify_effective_holder = false` so existing tenants receive no surprise end-user
 *   mail on deploy.
 *
 * Citus: distributed by `tenant` (colocated with `tenants`) before backfilling so the
 * table starts empty with no stale local heap. `create_distributed_table` cannot run
 * inside a transaction block, hence `transaction: false`.
 */

const { ensureTenantDistribution, hasConstraint } = require('./utils/citusDistribution.cjs');

const TABLE = 'asset_checkout_settings';

async function addCheck(knex, table, name, expr) {
  if (!(await hasConstraint(knex, table, name))) {
    await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable().primary();
      table.integer('default_checkout_period_days').nullable();
      table.integer('reminder_lead_days').nullable().defaultTo(3);
      table.boolean('default_requires_acceptance').notNullable().defaultTo(false);
      table.boolean('email_holders_on_checkout').notNullable().defaultTo(true);
      table.boolean('email_holders_on_checkin').notNullable().defaultTo(true);
      table.boolean('notify_effective_holder').notNullable().defaultTo(false);
      table.text('agreement_text').notNullable().defaultTo('');
      table.integer('agreement_version').notNullable().defaultTo(1);
      table.timestamp('agreement_updated_at', { useTz: true }).nullable();
      table.uuid('updated_by').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table
        .foreign('tenant', 'asset_checkout_settings_tenant_foreign')
        .references('tenant')
        .inTable('tenants')
        .onDelete('CASCADE');
    });
  }

  await addCheck(
    knex,
    TABLE,
    'asset_checkout_settings_default_period_check',
    'default_checkout_period_days IS NULL OR default_checkout_period_days >= 1',
  );
  await addCheck(
    knex,
    TABLE,
    'asset_checkout_settings_reminder_lead_check',
    'reminder_lead_days IS NULL OR reminder_lead_days >= 1',
  );
  await addCheck(
    knex,
    TABLE,
    'asset_checkout_settings_agreement_version_check',
    'agreement_version >= 1',
  );

  await ensureTenantDistribution(knex, TABLE);

  // Existing tenants default emails and acceptance off to avoid surprise end-user mail.
  await knex.raw(`
    INSERT INTO ${TABLE} (
      tenant,
      default_requires_acceptance,
      email_holders_on_checkout,
      email_holders_on_checkin,
      notify_effective_holder
    )
    SELECT tenant, false, false, false, false
    FROM tenants
    ON CONFLICT (tenant) DO NOTHING
  `);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
