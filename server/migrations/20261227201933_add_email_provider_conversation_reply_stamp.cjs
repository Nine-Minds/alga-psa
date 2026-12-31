exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('email_providers', 'conversation_reply_accepted_at'))) {
    await knex.schema.alterTable('email_providers', (table) => {
      table.timestamp('conversation_reply_accepted_at', { useTz: true }).nullable();
    });
  }
};

// Additive migration. Preserve the stamp if application code rolls back.
exports.down = async function down() {};
