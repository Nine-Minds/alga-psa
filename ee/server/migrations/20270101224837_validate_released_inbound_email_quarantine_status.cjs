exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE inbound_email_quarantine VALIDATE CONSTRAINT inbound_email_quarantine_status_check');
};

// The previous migration owns replacing the status constraint on rollback.
exports.down = async function down() {};

exports.config = { transaction: false };
