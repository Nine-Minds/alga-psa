const TABLE = 'email_conversation_send_operations';

exports.up = async function up(knex) {
  await knex.schema.alterTable(TABLE, (table) => {
    table.text('resend_provider_id');
    table.text('resend_email_id');
    table.timestamp('resend_wire_check_at', { useTz: true });
    table.unique(['tenant', 'resend_provider_id', 'resend_email_id'], 'email_conversation_resend_receipt_key');
  });
  await knex.raw(`CREATE INDEX email_conversation_resend_due_idx ON ?? (tenant, resend_wire_check_at)
    WHERE resend_wire_check_at IS NOT NULL`, [TABLE]);
};

exports.down = async function down(knex) {
  if (await knex(TABLE).whereNotNull('resend_wire_check_at').first()) {
    throw new Error('Cannot discard unresolved Resend threading evidence');
  }
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropIndex([], 'email_conversation_resend_due_idx');
    table.dropUnique([], 'email_conversation_resend_receipt_key');
    table.dropColumns('resend_provider_id', 'resend_email_id', 'resend_wire_check_at');
  });
};
