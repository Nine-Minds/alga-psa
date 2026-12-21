exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE algapay_command_outbox VALIDATE CONSTRAINT algapay_command_outbox_status_check');
  await knex.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS algapay_command_outbox_credit_resolution_idx
      ON algapay_command_outbox (tenant, next_attempt_at, command_id)
      WHERE status = 'held_for_credit'
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS algapay_command_outbox_credit_resolution_idx');
};
