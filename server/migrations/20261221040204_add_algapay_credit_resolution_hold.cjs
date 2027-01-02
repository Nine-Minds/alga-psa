exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE algapay_command_outbox DROP CONSTRAINT IF EXISTS algapay_command_outbox_status_check');
  await knex.raw(`
    ALTER TABLE algapay_command_outbox
      ADD CONSTRAINT algapay_command_outbox_status_check CHECK (
        status IN ('pending', 'in_flight', 'succeeded', 'failed', 'cancelled')
        OR (status = 'held_for_credit' AND operation = 'payment_request.publish'
            AND delegation_id IS NOT NULL AND attempt_count = 0 AND (payload -> 'amount') IS NULL)
      ) NOT VALID
  `);
};

exports.down = async function down(knex) {
  // Restoring the original constraint refuses rollback while held work exists.
  await knex.raw('ALTER TABLE algapay_command_outbox DROP CONSTRAINT IF EXISTS algapay_command_outbox_status_check');
  await knex.raw(`
    ALTER TABLE algapay_command_outbox
      ADD CONSTRAINT algapay_command_outbox_status_check
      CHECK (status IN ('pending', 'in_flight', 'succeeded', 'failed', 'cancelled'))
  `);
};
