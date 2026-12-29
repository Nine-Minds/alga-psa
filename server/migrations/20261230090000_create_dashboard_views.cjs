const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('dashboard_views'))) {
    await knex.schema.createTable('dashboard_views', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('view_id').notNullable();
      table.uuid('owner_id').notNullable();
      table.string('name', 80).notNullable();
      table.boolean('shared').notNullable().defaultTo(false);
      table.jsonb('layout').notNullable();
      table.primary(['tenant', 'view_id']);
      table.index(['tenant', 'owner_id']);
      table.index(['tenant', 'shared']);
    });
  }
  await ensureTenantDistribution(knex, 'dashboard_views');
  await inLockBoundedTransaction(knex, trx => ensureCompositeFk(trx, {
    table: 'dashboard_views',
    constraint: 'dashboard_views_owner_fk',
    columns: ['tenant', 'owner_id'],
    referencedTable: 'users',
    referencedColumns: ['tenant', 'user_id'],
    onDelete: 'CASCADE',
  }));
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('dashboard_views');
};
