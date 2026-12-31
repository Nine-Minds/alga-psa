// Read by Community admission even when the Pro matcher is unavailable.
exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE email_providers ADD COLUMN IF NOT EXISTS conversation_routes_issued_at timestamptz');
};

// Keep the admission signal across edition and code rollbacks.
exports.down = async function down() {};
