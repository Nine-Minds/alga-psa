'use strict';

const { resolve } = require('node:path');
const { ensureConcurrentIndex } = require(require.resolve('./utils/ensureConcurrentIndex.cjs', {
  paths: [__dirname, resolve(__dirname, '../../../server/migrations')],
}));

/**
 * Extension registry entries belong to the tenant that publishes them: an entry is identified by
 * (owner_tenant_id, publisher, name). Entries without a clear owner keep a NULL owner and stay unique by
 * (publisher, name) among themselves.
 */

const OWNER_INDEX = 'extension_registry_owner_publisher_name_uidx';
const UNOWNED_INDEX = 'extension_registry_unowned_publisher_name_uidx';
const BATCH_SIZE = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Unique indexes on exactly (publisher, name) that cover every row. */
async function fullUniqueIndexes(knex) {
  const { rows } = await knex.raw(`
    SELECT c.relname AS name
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'extension_registry'::regclass AND i.indisunique AND i.indpred IS NULL
       AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
              FROM pg_attribute a
             WHERE a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey::int2[])) = ARRAY['name', 'publisher']`);
  return rows.map((row) => row.name);
}

/** Set the owner of entries installed by exactly one tenant; disabled installs count as installs. */
async function backfillOwners(knex) {
  let lastId = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await knex.raw(
      'SELECT id FROM extension_registry WHERE owner_tenant_id IS NULL AND id > ? ORDER BY id LIMIT ?',
      [lastId, BATCH_SIZE],
    );
    if (page.rows.length === 0) return;
    const ids = page.rows.map((row) => row.id);
    lastId = ids[ids.length - 1];

    const installs = await knex.raw(
      'SELECT DISTINCT registry_id, tenant_id::text AS tenant_id FROM tenant_extension_install WHERE registry_id = ANY(?::uuid[])',
      [ids],
    );
    const tenantsByEntry = new Map();
    for (const row of installs.rows) {
      const tenants = tenantsByEntry.get(row.registry_id) ?? new Set();
      tenants.add(row.tenant_id.trim().toLowerCase());
      tenantsByEntry.set(row.registry_id, tenants);
    }

    for (const [id, tenants] of tenantsByEntry) {
      const [owner] = tenants;
      if (tenants.size !== 1 || !UUID_PATTERN.test(owner)) continue;
      await knex.raw(
        'UPDATE extension_registry SET owner_tenant_id = ? WHERE id = ? AND owner_tenant_id IS NULL',
        [owner, id],
      );
    }
  }
}

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  // Same type as tenant_extension_install.tenant_id.
  await knex.raw('ALTER TABLE extension_registry ADD COLUMN IF NOT EXISTS owner_tenant_id varchar(255)');

  await backfillOwners(knex);

  await ensureConcurrentIndex(knex, OWNER_INDEX, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS extension_registry_owner_publisher_name_uidx
      ON extension_registry (owner_tenant_id, publisher, name) WHERE owner_tenant_id IS NOT NULL`);
  await ensureConcurrentIndex(knex, UNOWNED_INDEX, `
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS extension_registry_unowned_publisher_name_uidx
      ON extension_registry (publisher, name) WHERE owner_tenant_id IS NULL`);

  // Last, so entries are never without a uniqueness rule.
  // migration-lint: allow 3 - replaced by the two partial unique indexes created above
  await knex.raw('ALTER TABLE extension_registry DROP CONSTRAINT IF EXISTS extension_registry_publisher_name_unique');
  for (const name of await fullUniqueIndexes(knex)) {
    // migration-lint: allow UNRESOLVED - same constraint under a name looked up in the catalog
    await knex.raw('ALTER TABLE extension_registry DROP CONSTRAINT IF EXISTS ??', [name]);
  }
  const remaining = await fullUniqueIndexes(knex);
  if (remaining.length > 0) {
    throw new Error(`extension_registry is still unique by (publisher, name) through ${remaining.join(', ')}`);
  }
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  const { rows } = await knex.raw(
    'SELECT publisher, name FROM extension_registry GROUP BY publisher, name HAVING count(*) > 1 LIMIT 1',
  );
  if (rows.length > 0) {
    throw new Error(
      'Cannot restore the (publisher, name) constraint: several tenants now have an entry with the same publisher and name.',
    );
  }

  await knex.raw('ALTER TABLE extension_registry DROP CONSTRAINT IF EXISTS extension_registry_publisher_name_unique');
  await knex.raw(
    'ALTER TABLE extension_registry ADD CONSTRAINT extension_registry_publisher_name_unique UNIQUE (publisher, name)',
  );
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS extension_registry_owner_publisher_name_uidx');
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS extension_registry_unowned_publisher_name_uidx');
  await knex.raw('ALTER TABLE extension_registry DROP COLUMN IF EXISTS owner_tenant_id');
};

exports.config = { transaction: false };
