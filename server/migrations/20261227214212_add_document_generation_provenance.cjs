exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE documents ADD COLUMN IF NOT EXISTS generation_key text');
  await knex.raw('ALTER TABLE documents ADD COLUMN IF NOT EXISTS generation_sha256 varchar(64)');

  // A failed concurrent build can leave an invalid index on the coordinator.
  // Drop it through the coordinator so Citus also removes any shard copies.
  const { rows } = await knex.raw(`
    SELECT 1
    FROM pg_catalog.pg_index
    WHERE indrelid = 'documents'::regclass
      AND indexrelid = to_regclass('documents_tenant_generation_key_unique')
      AND NOT indisvalid
  `);
  if (rows.length > 0) {
    await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS documents_tenant_generation_key_unique');
  }

  // Both columns are new and null for historical rows, including any old
  // Citus parent-heap rows. The index includes the tenant distribution key.
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS documents_tenant_generation_key_unique
      ON documents (tenant, generation_key)
      WHERE generation_key IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS documents_tenant_generation_key_unique');
  await knex.raw('ALTER TABLE documents DROP COLUMN IF EXISTS generation_key');
  await knex.raw('ALTER TABLE documents DROP COLUMN IF EXISTS generation_sha256');
};

exports.config = { transaction: false };
