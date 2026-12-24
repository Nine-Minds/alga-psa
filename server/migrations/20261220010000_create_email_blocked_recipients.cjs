const { ensureTenantDistribution, ensureCompositeFk } = require('./utils/citusDistribution.cjs');

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('email_blocked_recipients'))) {
    await knex.schema.createTable('email_blocked_recipients', (table) => {
      table.uuid('tenant').notNullable();
      table.string('email_address', 254).notNullable();
      table.primary(['tenant', 'email_address']);
    });
  }

  await ensureTenantDistribution(knex, 'email_blocked_recipients');
  await ensureCompositeFk(knex, {
    table: 'email_blocked_recipients',
    constraint: 'email_blocked_recipients_tenant_fk',
    columns: ['tenant'],
    referencedTable: 'tenants',
    referencedColumns: ['tenant'],
    onDelete: 'CASCADE',
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('email_blocked_recipients');
};

exports.config = { transaction: false };
