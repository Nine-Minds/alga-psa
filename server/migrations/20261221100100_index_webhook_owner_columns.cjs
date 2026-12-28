const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

exports.config = { transaction: false };

const INDEXES = [
  ['webhooks_tenant_owner_kind_idx', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS webhooks_tenant_owner_kind_idx ON webhooks (tenant, owner_kind)'],
  ['webhooks_tenant_owner_connection_idx', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS webhooks_tenant_owner_connection_idx ON webhooks (tenant, owner_connection_id)'],
  ['webhooks_tenant_expires_at_idx', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS webhooks_tenant_expires_at_idx ON webhooks (tenant, expires_at)'],
  [
    'webhooks_tenant_subscription_key_uidx',
    'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS webhooks_tenant_subscription_key_uidx ON webhooks (tenant, subscription_key) WHERE subscription_key IS NOT NULL',
  ],
];

/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('webhooks', 'owner_kind'))) return;
  for (const [name, createSql] of INDEXES) {
    await ensureConcurrentIndex(knex, name, createSql);
  }
};

/** @param { import('knex').Knex } knex */
exports.down = async function down(knex) {
  for (const [name] of INDEXES) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  }
};
