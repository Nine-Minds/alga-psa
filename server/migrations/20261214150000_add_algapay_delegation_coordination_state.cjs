'use strict';

/**
 * AlgaPay delegation balance & coordination state (plan pl-9b55ce36, slice S9, feature F007).
 *
 * Placement: CE (`server/migrations`) because AlgaPay is shared by Essentials (CE) and Pro (EE).
 *
 * Additive, nullable columns without defaults on `algapay_invoice_delegations`:
 *   - `effective_amount_minor` (bigint): last balance (in integer minor units) confirmed at AlgaPay
 *     (updated on publish, amend, lifecycle events, status reads, and snapshot reconciliation).
 *   - `pending_amount_minor` (bigint): local invoice balance due awaiting remote sync
 *     (`amend` / `withdraw` / reconciliation), cleared once remote state matches.
 *   - `coordination_state` (jsonb): non-secret, payer-PII-free coordination bookkeeping
 *     (pending action, local change counter, outside-settlement mismatches, blocked reason,
 *     last known remote paid/remaining amounts, reconciliation timestamps).
 *
 * Citus: adding nullable columns without defaults is metadata-only and propagates across shards
 * safely. `hasTable` and `hasColumn` guards make every step retry-safe.
 */

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('algapay_invoice_delegations'))) {
    return;
  }

  if (!(await knex.schema.hasColumn('algapay_invoice_delegations', 'effective_amount_minor'))) {
    await knex.raw(
      'ALTER TABLE algapay_invoice_delegations ADD COLUMN effective_amount_minor bigint',
    );
  }

  if (!(await knex.schema.hasColumn('algapay_invoice_delegations', 'pending_amount_minor'))) {
    await knex.raw(
      'ALTER TABLE algapay_invoice_delegations ADD COLUMN pending_amount_minor bigint',
    );
  }

  if (!(await knex.schema.hasColumn('algapay_invoice_delegations', 'coordination_state'))) {
    await knex.raw(
      'ALTER TABLE algapay_invoice_delegations ADD COLUMN coordination_state jsonb',
    );
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('algapay_invoice_delegations'))) {
    return;
  }

  if (await knex.schema.hasColumn('algapay_invoice_delegations', 'coordination_state')) {
    await knex.raw('ALTER TABLE algapay_invoice_delegations DROP COLUMN coordination_state');
  }

  if (await knex.schema.hasColumn('algapay_invoice_delegations', 'pending_amount_minor')) {
    await knex.raw('ALTER TABLE algapay_invoice_delegations DROP COLUMN pending_amount_minor');
  }

  if (await knex.schema.hasColumn('algapay_invoice_delegations', 'effective_amount_minor')) {
    await knex.raw('ALTER TABLE algapay_invoice_delegations DROP COLUMN effective_amount_minor');
  }
};
