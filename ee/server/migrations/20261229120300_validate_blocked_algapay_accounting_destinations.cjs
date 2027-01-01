exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE accounting_sync_operations VALIDATE CONSTRAINT accounting_sync_algapay_binding_check');
};

exports.down = async function down() {
  throw new Error('Retain the AlgaPay accounting destination constraint when rolling back.');
};

exports.config = { transaction: false };
