exports.up = async function up(knex) {
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS accounting_sync_algapay_effect_unique
      ON accounting_sync_operations (tenant, algapay_effect_id)
      WHERE algapay_effect_id IS NOT NULL
  `);
  await knex.raw('ALTER TABLE accounting_sync_operations VALIDATE CONSTRAINT accounting_sync_algapay_effect_fk');
  await knex.raw('ALTER TABLE accounting_sync_operations VALIDATE CONSTRAINT accounting_sync_algapay_binding_check');
};

exports.down = async function down() {
  throw new Error('Retain the unique accounting effect key when rolling back AlgaPay adjustment admission.');
};

exports.config = { transaction: false };
