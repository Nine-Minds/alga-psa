'use strict';

const tableName = 'zoom_phone_pending_media';
const tenantFk = `${tableName}_tenant_foreign`;

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable(tableName))) {
    await knex.schema.createTable(tableName, (table) => {
      table.uuid('tenant').notNullable();
      table.text('account_id').notNullable();
      table.text('call_id').notNullable();
      table.text('element_id').notNullable();
      table.text('event').notNullable();
      table.text('media_id').notNullable();
      table.jsonb('element').notNullable();
      table.primary(['tenant', 'account_id', 'call_id', 'element_id', 'event', 'media_id']);
    });
  }
  const { ensureTenantDistribution, hasConstraint } = require('./utils/citusDistribution.cjs');
  await ensureTenantDistribution(knex, tableName);
  if (!(await hasConstraint(knex, tableName, tenantFk))) {
    await knex.schema.alterTable(tableName, (table) => {
      table.foreign('tenant').references('tenants.tenant');
    });
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists(tableName);
};
