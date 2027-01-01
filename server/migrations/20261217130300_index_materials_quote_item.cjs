const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

// Lookups "which lines of this quote are already materials" read (tenant, quote_item_id).
// Built CONCURRENTLY so adding materials is never blocked; an invalid leftover of an interrupted
// build is dropped and rebuilt by ensureConcurrentIndex.
exports.config = { transaction: false };

const INDEXES = [
  { table: 'ticket_materials', name: 'ticket_materials_tenant_quote_item_idx' },
  { table: 'project_materials', name: 'project_materials_tenant_quote_item_idx' },
];

exports.up = async function up(knex) {
  for (const { table, name } of INDEXES) {
    if (!(await knex.schema.hasColumn(table, 'quote_item_id'))) continue;
    await ensureConcurrentIndex(
      knex,
      name,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${table} (tenant, quote_item_id) WHERE quote_item_id IS NOT NULL`,
    );
  }
};

exports.down = async function down(knex) {
  for (const { name } of INDEXES) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  }
};
