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

const COLUMNS = [
  { table: 'algapay_invoice_delegations', column: 'hosted_url', type: 'text' },
  { table: 'default_billing_settings', column: 'algapay_preferences', type: 'jsonb' },
  { table: 'client_billing_settings', column: 'algapay_preferences', type: 'jsonb' },
  { table: 'client_billing_profiles', column: 'algapay_preferences', type: 'jsonb' },
  { table: 'invoices', column: 'algapay_preferences', type: 'jsonb' },
];

exports.up = async function up(knex) {
  for (const { table, column, type } of COLUMNS) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (await knex.schema.hasColumn(table, column)) continue;
    await knex.raw(`ALTER TABLE ?? ADD COLUMN ?? ${type}`, [table, column]);
  }
};

exports.down = async function down(knex) {
  for (const { table, column } of [...COLUMNS].reverse()) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (!(await knex.schema.hasColumn(table, column))) continue;
    await knex.raw('ALTER TABLE ?? DROP COLUMN ??', [table, column]);
  }
};
