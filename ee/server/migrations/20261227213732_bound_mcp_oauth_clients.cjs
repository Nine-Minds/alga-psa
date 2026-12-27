// Both tables are instance-wide, coordinator-local tables under Citus.
exports.up = async function up(knex) {
  await knex.schema.alterTable('mcp_oauth_clients', (table) => {
    table.timestamp('expires_at', { useTz: true }).nullable();
    table.index(['expires_at', 'last_seen_at'], 'mcp_oauth_clients_expiry_seen_idx');
  });
  await knex.raw('CREATE INDEX mcp_oauth_active_grant_client_idx ON mcp_oauth_grants (client_id) WHERE revoked_at IS NULL');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX mcp_oauth_active_grant_client_idx');
  await knex.schema.alterTable('mcp_oauth_clients', (table) => {
    table.dropIndex(['expires_at', 'last_seen_at'], 'mcp_oauth_clients_expiry_seen_idx');
    table.dropColumn('expires_at');
  });
};
