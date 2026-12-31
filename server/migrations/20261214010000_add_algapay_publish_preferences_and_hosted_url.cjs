'use strict';

/**
 * AlgaPay invoice publication persistence (plan pl-9b55ce36, slice S7, feature F006).
 *
 * Placement: CE (`server/migrations`) because AlgaPay is shared by Essentials (CE) and Pro (EE).
 *
 * Additive, nullable columns only:
 *   - `algapay_invoice_delegations.hosted_url` (text): revocable guest hosted checkout URL
 *     returned by AlgaPay (`POST /v1/payment-requests` and `GET /v1/snapshot`), independent of
 *     any public PSA origin.
 *   - `algapay_preferences` (jsonb, nullable) on the 4-level billing precedence chain:
 *       1. `default_billing_settings` (MSP level)
 *       2. `client_billing_settings` (client level)
 *       3. `client_billing_profiles` (billing profile level)
 *       4. `invoices` (invoice level)
 *     Each nullable field inherits from its parent level; non-secret config only.
 *
 * Citus: adding nullable columns without defaults is metadata-only and propagates across shards
 * safely. `hasTable` and `hasColumn` guards make every step retry-safe.
 */

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (
    (await knex.schema.hasTable('algapay_invoice_delegations')) &&
    !(await knex.schema.hasColumn('algapay_invoice_delegations', 'hosted_url'))
  ) {
    await knex.raw('ALTER TABLE algapay_invoice_delegations ADD COLUMN hosted_url text');
  }

  if (
    (await knex.schema.hasTable('default_billing_settings')) &&
    !(await knex.schema.hasColumn('default_billing_settings', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE default_billing_settings ADD COLUMN algapay_preferences jsonb');
  }

  if (
    (await knex.schema.hasTable('client_billing_settings')) &&
    !(await knex.schema.hasColumn('client_billing_settings', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE client_billing_settings ADD COLUMN algapay_preferences jsonb');
  }

  if (
    (await knex.schema.hasTable('client_billing_profiles')) &&
    !(await knex.schema.hasColumn('client_billing_profiles', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE client_billing_profiles ADD COLUMN algapay_preferences jsonb');
  }

  if (
    (await knex.schema.hasTable('invoices')) &&
    !(await knex.schema.hasColumn('invoices', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE invoices ADD COLUMN algapay_preferences jsonb');
  }
};

exports.down = async function down(knex) {
  if (
    (await knex.schema.hasTable('invoices')) &&
    (await knex.schema.hasColumn('invoices', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE invoices DROP COLUMN algapay_preferences');
  }

  if (
    (await knex.schema.hasTable('client_billing_profiles')) &&
    (await knex.schema.hasColumn('client_billing_profiles', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE client_billing_profiles DROP COLUMN algapay_preferences');
  }

  if (
    (await knex.schema.hasTable('client_billing_settings')) &&
    (await knex.schema.hasColumn('client_billing_settings', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE client_billing_settings DROP COLUMN algapay_preferences');
  }

  if (
    (await knex.schema.hasTable('default_billing_settings')) &&
    (await knex.schema.hasColumn('default_billing_settings', 'algapay_preferences'))
  ) {
    await knex.raw('ALTER TABLE default_billing_settings DROP COLUMN algapay_preferences');
  }

  if (
    (await knex.schema.hasTable('algapay_invoice_delegations')) &&
    (await knex.schema.hasColumn('algapay_invoice_delegations', 'hosted_url'))
  ) {
    await knex.raw('ALTER TABLE algapay_invoice_delegations DROP COLUMN hosted_url');
  }
};
