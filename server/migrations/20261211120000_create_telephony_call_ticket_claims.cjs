'use strict';

/**
 * A technician who starts a ticket for a call they are on *claims* that call,
 * so the automatic ticket the hangup would otherwise mint is suppressed — and
 * the call ends with exactly one ticket however the two race.
 *
 * Deliberately a short-lived claim, not a ledger row: opening the quick call
 * screen is an intention, and an abandoned intention must leave the automatic
 * ticket free to happen (the claim's `expires_at` is when that is re-checked).
 *
 * `provider_call_id` is null for the softphone link and for 3CX, whose
 * ReportCall id is a hash the ring-time event never carries; those claims are
 * matched on provider + number + user + ring time instead.
 */

const TABLE_NAME = 'telephony_call_ticket_claims';

async function constraintExists(knex, tableName, constraintName) {
  const result = await knex.raw(
    `SELECT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = ? AND conrelid = ?::regclass
    ) AS present`,
    [constraintName, tableName]
  );
  return Boolean(result.rows?.[0]?.present);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE_NAME))) {
    await knex.schema.createTable(TABLE_NAME, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('claim_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('provider').notNullable();
      table.text('provider_call_id').nullable();
      table.text('phone_number_e164').nullable();
      table.text('direction').notNullable().defaultTo('inbound');
      table.uuid('user_id').notNullable();
      table.uuid('client_id').nullable();
      table.uuid('contact_id').nullable();
      table.uuid('ticket_id').nullable();
      table.text('status').notNullable().defaultTo('pending');
      table.text('source').notNullable().defaultTo('card');
      // When the call rang, so a claim can only consume the call it belongs to
      // and not the same caller's next one.
      table.timestamp('ring_at', { useTz: true }).nullable();
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.timestamp('settled_at', { useTz: true }).nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'claim_id']);
    });
  }

  if (!(await constraintExists(knex, TABLE_NAME, `${TABLE_NAME}_status_check`))) {
    await knex.raw(`
      ALTER TABLE ${TABLE_NAME}
      ADD CONSTRAINT ${TABLE_NAME}_status_check
      CHECK (status IN ('pending', 'linked', 'cancelled', 'expired'))
    `);
  }
  if (!(await constraintExists(knex, TABLE_NAME, `${TABLE_NAME}_source_check`))) {
    await knex.raw(`
      ALTER TABLE ${TABLE_NAME}
      ADD CONSTRAINT ${TABLE_NAME}_source_check
      CHECK (source IN ('card', 'link'))
    `);
  }

  // One pending claim per identified call: a second browser tab re-uses the
  // first tab's claim instead of opening a competing one.
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_${TABLE_NAME}_pending_call
    ON ${TABLE_NAME} (tenant, provider, provider_call_id)
    WHERE provider_call_id IS NOT NULL AND status = 'pending'
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_pending_number
    ON ${TABLE_NAME} (tenant, provider, phone_number_e164, ring_at DESC)
    WHERE status = 'pending'
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_expiry
    ON ${TABLE_NAME} (tenant, status, expires_at)
  `);

  const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');
  await ensureTenantDistribution(knex, TABLE_NAME);

  if (!(await constraintExists(knex, TABLE_NAME, `${TABLE_NAME}_tenant_foreign`))) {
    await knex.raw(`
      ALTER TABLE ${TABLE_NAME}
      ADD CONSTRAINT ${TABLE_NAME}_tenant_foreign
      FOREIGN KEY (tenant) REFERENCES tenants(tenant)
    `);
  }

  // Ticket/contact/client/user references are kept by convention, like
  // telephony_call_intents: a claim must stay auditable (and must keep
  // suppressing) if the ticket it made is later merged or deleted. The sweep
  // purges settled claims, so nothing accumulates.
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};

// create_distributed_table cannot run inside a transaction on Citus.
exports.config = { transaction: false };
