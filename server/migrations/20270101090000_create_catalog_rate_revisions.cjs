const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

const TABLE = 'catalog_rate_revisions';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').primary();
      table.bigInteger('revision').notNullable();
      table.text('writer_transaction').notNullable();
    });
  }
  await ensureTenantDistribution(knex, TABLE);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
