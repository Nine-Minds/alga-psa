exports.config = { transaction: false };

/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('webhooks'))) return;
  await knex.raw('ALTER TABLE webhooks VALIDATE CONSTRAINT webhooks_owner_kind_check');
  await knex.raw('ALTER TABLE webhooks VALIDATE CONSTRAINT webhooks_delivery_profile_check');
  await knex.raw('ALTER TABLE webhooks VALIDATE CONSTRAINT webhooks_payload_mode_check');
};

// 20261221100000_add_webhook_owner_and_delivery_profile_columns.cjs owns and removes these constraints.
exports.down = async function down() {};
