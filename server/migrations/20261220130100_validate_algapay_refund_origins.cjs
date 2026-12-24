'use strict';

const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const creditTables = ['invoices', 'transactions', 'credit_tracking'];

exports.up = async function up(knex) {
  for (const table of creditTables) {
    const index = `${table}_refund_origin_idx`;
    await ensureConcurrentIndex(knex, index, `
      CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index}
        ON ${table} (tenant, refund_origin_leg_id) WHERE refund_origin_leg_id IS NOT NULL
    `);
    await knex.raw('ALTER TABLE ?? VALIDATE CONSTRAINT ??', [table, `${table}_refund_origin_profile_check`]);
    await knex.raw('ALTER TABLE ?? VALIDATE CONSTRAINT ??', [table, `${table}_refund_origin_fk`]);
  }
};

exports.down = async function down(knex) {
  for (const table of creditTables) {
    await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [`${table}_refund_origin_idx`]);
  }
};

exports.config = { transaction: false };
