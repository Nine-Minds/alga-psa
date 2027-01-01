const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

// Remember-device ("known device") 2FA skip tokens. Only the SHA-256 hash of a high-entropy
// token is stored; the raw token lives in an HttpOnly cookie on the user's browser. Rows are
// bound to (tenant, user), expire, and can be revoked. user_agent is display metadata only.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('remember_device_tokens'))) {
    await knex.schema.createTable('remember_device_tokens', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('token_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('user_id').notNullable();
      table.text('token_hash').notNullable();
      table.text('user_agent').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('last_used_at', { useTz: true }).nullable();
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.timestamp('revoked_at', { useTz: true }).nullable();
      table.primary(['tenant', 'token_id']);
      table.unique(['tenant', 'token_hash'], { indexName: 'remember_device_tokens_tenant_hash_uq' });
      table.index(['tenant', 'user_id'], 'remember_device_tokens_user_idx');
    });
  }
  await ensureTenantDistribution(knex, 'remember_device_tokens');
};

exports.config = { transaction: false };

// Forward-only: a blue/green release still serving may read this table.
exports.down = async function down() {
  throw new Error('create_remember_device_tokens is forward-only; drop the table in a later contract migration');
};
