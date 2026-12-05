const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('ticket_email_event_deliveries'))) {
    await knex.schema.createTable('ticket_email_event_deliveries', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('event_id').notNullable();
      table.text('recipient').notNullable();
      table.string('state', 16).notNullable();
      table.integer('attempts').notNullable().defaultTo(1);
      table.text('last_error').nullable();
      table.text('error_code').nullable();
      table.boolean('requires_reconciliation').notNullable().defaultTo(false);
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'event_id', 'recipient']);
      table.index(['tenant', 'state', 'updated_at'], 'ticket_email_event_deliveries_recovery_idx');
      table.check("state IN ('sending', 'sent', 'failed')", [], 'ticket_email_event_deliveries_state_check');
    });
  }
  await ensureTenantDistribution(knex, 'ticket_email_event_deliveries');
};

// Forward-only: the ledger records sends the next release must still be able to
// reconcile, and the release still serving during blue/green reads the table, so
// no rollback of this migration may drop it (upgrade-order gate). A downgrade
// stops writing to the ledger and leaves the table for a later, explicit
// archival migration to remove.
exports.down = async function down() {
  throw new Error('ticket_email_event_deliveries is forward-only; reconcile and archive deliveries before removing the table.');
};

exports.config = { transaction: false };
