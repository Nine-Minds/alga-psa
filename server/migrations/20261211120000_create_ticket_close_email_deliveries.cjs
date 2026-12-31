const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

// One delivery row per actual recipient of a Ticket Closed email, keyed by the close event that
// produced it: (tenant, close_event_id, recipient). Same claim protocol as the comment-email
// ledger (shared/lib/deliveryLedger.ts), deliberately a separate identity — an already-sent
// comment email must never suppress a legitimate close, and a replay of the same close must not
// mail anyone twice. Cc/Bcc ride on another recipient's message and are recorded with their role.
// New table only: no trigger, no change to an existing table, no backfill.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('ticket_close_email_deliveries'))) {
    await knex.schema.createTable('ticket_close_email_deliveries', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('close_event_id').notNullable();
      table.text('recipient').notNullable();
      table.text('recipient_role').notNullable().defaultTo('to');
      table.string('state', 16).notNullable().defaultTo('sending');
      table.integer('attempts').notNullable().defaultTo(1);
      table.text('last_error').nullable();
      table.text('error_code').nullable();
      table.boolean('requires_reconciliation').notNullable().defaultTo(false);
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'close_event_id', 'recipient']);
      table.index(['tenant', 'state', 'updated_at'], 'ticket_close_email_deliveries_recovery_idx');
      table.check("state IN ('sending', 'sent', 'failed')", [], 'ticket_close_email_deliveries_state_check');
      table.check("recipient_role IN ('to', 'cc', 'bcc')", [], 'ticket_close_email_deliveries_role_check');
    });
  }
  await ensureTenantDistribution(knex, 'ticket_close_email_deliveries');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('ticket_close_email_deliveries'))) return;
  if (await knex('ticket_close_email_deliveries').first()) {
    throw new Error('Cannot remove retained close email deliveries');
  }
  await knex.schema.dropTable('ticket_close_email_deliveries');
};

exports.config = { transaction: false };
