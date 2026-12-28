'use strict';

const { tenantDb } = require('./utils/tenantDb.cjs');

// Match the optional fields from the original backfill, including whitespace
// that PostgreSQL's default TRIM leaves behind.
const BATCH_SIZE = 500;
const OPTIONAL_COLUMNS = [
  'location_name',
  'address_line2',
  'address_line3',
  'state_province',
  'postal_code',
  'region_code',
  'notes',
];

exports.up = async function up(knex) {
  const tenants = await tenantDb(knex, '__migration__')
    .unscoped('client_locations', 'enumerate tenants for client location whitespace cleanup')
    .distinct('tenant')
    .pluck('tenant');
  for (const tenant of tenants) {
    const db = tenantDb(knex, tenant);
    for (const column of OPTIONAL_COLUMNS) {
      while (true) {
        const locationIds = await db.table('client_locations')
          .whereRaw('?? ~ ?', [column, '^\\s*$'])
          .orderBy('location_id')
          .limit(BATCH_SIZE)
          .forUpdate()
          .pluck('location_id');
        if (locationIds.length === 0) break;

        await db.table('client_locations')
          .whereIn('location_id', locationIds)
          .update({ [column]: null });
        if (locationIds.length < BATCH_SIZE) break;
      }
    }
  }
};

exports.down = async function down() {
  // The original whitespace has no recoverable information.
};
