'use strict';

// Run against an isolated Citus coordinator with an active worker:
// SERVICE_REQUEST_CITUS_URL=postgres://… node server/test-utils/verifyServiceRequestScopeCitus.cjs
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const knex = require('knex');
const migration = require('../migrations/20261220120000_add_service_request_scope_to_client_portal_visibility_groups.cjs');

const connection = process.env.SERVICE_REQUEST_CITUS_URL;
assert.ok(connection, 'Set SERVICE_REQUEST_CITUS_URL to an isolated distributed Citus test database.');

const schema = `request_scope_test_${randomUUID().replaceAll('-', '')}`;
const db = knex({ client: 'pg', connection, searchPath: [schema, 'public'], pool: { min: 0, max: 1 } });

async function verify() {
  assert.equal(migration.config.transaction, false);
  const { rows: workers } = await db.raw('SELECT * FROM citus_get_active_worker_nodes()');
  assert.ok(workers.length > 0, 'The coordinator must have an active worker.');
  const { rows: version } = await db.raw('SELECT citus_version() AS version');
  console.log(version[0].version);
  console.log('Active workers:', workers);
  await db.schema.createSchema(schema);
  try {
    await db.raw(`CREATE TABLE client_portal_visibility_groups (
      tenant uuid NOT NULL, group_id uuid NOT NULL, client_id uuid NOT NULL,
      ticket_scope text NOT NULL, PRIMARY KEY (tenant, group_id)
    )`);
    await db.raw(`CREATE TABLE contacts (
      tenant uuid NOT NULL, contact_name_id uuid NOT NULL, client_id uuid NOT NULL,
      portal_visibility_group_id uuid, PRIMARY KEY (tenant, contact_name_id)
    )`);
    const tables = ['client_portal_visibility_groups', 'contacts'];
    for (const table of tables) {
      await db.raw("SELECT create_distributed_table(?::regclass, 'tenant')", [table]);
      const { rows: [distribution] } = await db.raw(`
        SELECT p.partmethod, count(DISTINCT s.shardid)::int AS shards,
          count(*) FILTER (WHERE n.groupid > 0)::int AS worker_placements
        FROM pg_dist_partition p
        JOIN pg_dist_shard s USING (logicalrelid)
        JOIN pg_dist_placement a USING (shardid)
        JOIN pg_dist_node n USING (groupid)
        WHERE p.logicalrelid = ?::regclass
        GROUP BY p.partmethod
      `, [table]);
      assert.equal(distribution.partmethod, 'h');
      assert.ok(distribution.shards > 1 && distribution.worker_placements > 0);
      console.log(table, distribution);
    }
    const groups = () => db('client_portal_visibility_groups');
    const client = { tenant: randomUUID(), client_id: randomUUID(), group_id: randomUUID(), ticket_scope: 'client' };
    const contact = { ...client, group_id: randomUUID(), ticket_scope: 'contact' };
    await groups().insert([client, contact]);
    await migration.up(db);
    const scopeOf = async group => (await groups().where({ tenant: group.tenant, group_id: group.group_id }).first()).service_request_scope;
    assert.equal(await scopeOf(client), 'client');
    assert.equal(await scopeOf(contact), 'contact');
    const newGroup = { ...client, group_id: randomUUID() };
    await groups().insert(newGroup);
    assert.equal(await scopeOf(newGroup), 'contact');
    for (const scope of ['contact', 'group', 'client']) {
      await groups().where({ tenant: newGroup.tenant, group_id: newGroup.group_id }).update({ service_request_scope: scope });
      assert.equal(await scopeOf(newGroup), scope);
    }
    await assert.rejects(groups().insert({ ...client, group_id: randomUUID(), service_request_scope: 'invalid' }), { code: '23514' });
    await assert.rejects(groups().insert({ ...client, group_id: randomUUID(), service_request_scope: null }), { code: '23502' });
    const { rows: [column] } = await db.raw(`
      SELECT a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default_value
      FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'client_portal_visibility_groups'::regclass AND a.attname = 'service_request_scope'
    `);
    assert.deepEqual(column, { attnotnull: true, default_value: "'contact'::text" });
    const { rows: [index] } = await db.raw(`
      SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i WHERE i.indexrelid = 'idx_contacts_tenant_client_visibility_group'::regclass
    `);
    assert.equal(index.indisvalid, true);
    assert.match(index.definition, /USING btree \(tenant, client_id, portal_visibility_group_id\) WHERE \(portal_visibility_group_id IS NOT NULL\)$/);
    const { rows: workerIndexes } = await db.raw(`
      SELECT success, result FROM run_command_on_shards('contacts', $command$
        SELECT count(*) FROM pg_index i
        WHERE i.indrelid = '%s'::regclass AND i.indisvalid
          AND pg_get_indexdef(i.indexrelid) LIKE '%%(tenant, client_id, portal_visibility_group_id) WHERE (portal_visibility_group_id IS NOT NULL)%%'
      $command$)
    `);
    assert.ok(workerIndexes.length > 1);
    for (const index of workerIndexes) assert.deepEqual(index, { success: true, result: '1' });
    await groups().where({ tenant: client.tenant, group_id: client.group_id }).update({ service_request_scope: 'group' });
    await migration.up(db);
    assert.equal(await scopeOf(client), 'group');
    assert.equal(await scopeOf(contact), 'contact');
    console.log('Coordinator index:', index);
    console.log('Valid worker indexes per placement:', workerIndexes.map(index => Number(index.result)));
    console.log('Passed distributed migration, backfill, default, constraint, worker indexes and rerun checks.');
  } finally {
    await db.schema.dropSchemaIfExists(schema, true);
  }
}

verify().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.destroy());
