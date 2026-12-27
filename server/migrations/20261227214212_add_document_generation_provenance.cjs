exports.up = async function up(knex) {
  await knex.schema.alterTable('documents', (table) => {
    table.text('generation_key');
    table.string('generation_sha256', 64);
  });

  // Both columns are new and null for historical rows, including any old
  // Citus parent-heap rows. The index includes the tenant distribution key.
  await knex.raw(`
    CREATE UNIQUE INDEX documents_tenant_generation_key_unique
      ON documents (tenant, generation_key)
      WHERE generation_key IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX documents_tenant_generation_key_unique');
  await knex.schema.alterTable('documents', (table) => {
    table.dropColumns('generation_key', 'generation_sha256');
  });
};

exports.config = { transaction: true };
