'use strict';

// Run against an isolated Citus coordinator with an active worker:
// SERVICE_REQUEST_CITUS_URL=postgres://… node server/test-utils/verifyServiceRequestScopeCitus.cjs
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const knex = require('knex');
const migration = require('../migrations/20261226120000_add_service_request_scope_to_client_portal_visibility_groups.cjs');
const validation = require('../migrations/20261226120100_validate_service_request_scope_check.cjs');

const connection = process.env.SERVICE_REQUEST_CITUS_URL;
assert.ok(connection, 'Set SERVICE_REQUEST_CITUS_URL to an isolated distributed Citus test database.');

const schema = `request_scope_test_${randomUUID().replaceAll('-', '')}`;
const db = knex({ client: 'pg', connection, searchPath: [schema, 'public'], pool: { min: 0, max: 1 } });

async function verify() {
  assert.equal(migration.config.transaction, false);
  assert.equal(validation.config.transaction, false);
  const { rows: workers } = await db.raw('SELECT * FROM citus_get_active_worker_nodes()');
  assert.ok(workers.length > 0, 'The coordinator must have an active worker.');
  const { rows: version } = await db.raw('SELECT citus_version() AS version');
  console.log(version[0].version);
  console.log('Active workers:', workers);
  await db.schema.createSchema(schema);
  try {
    await db.raw(`CREATE TABLE client_portal_visibility_groups (
      tenant uuid NOT NULL, group_id uuid NOT NULL, client_id uuid NOT NULL,
      ticket_scope text NOT NULL, limits_portal_visibility boolean NOT NULL DEFAULT true,
      PRIMARY KEY (tenant, group_id)
    )`);
    await db.raw(`CREATE TABLE contacts (
      tenant uuid NOT NULL, contact_name_id uuid NOT NULL, client_id uuid NOT NULL,
      PRIMARY KEY (tenant, contact_name_id)
    )`);
    await db.raw(`CREATE TABLE client_portal_visibility_group_contacts (
      tenant uuid NOT NULL, group_id uuid NOT NULL, contact_name_id uuid NOT NULL,
      PRIMARY KEY (tenant, group_id, contact_name_id)
    )`);
    const tables = ['client_portal_visibility_groups', 'contacts', 'client_portal_visibility_group_contacts'];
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
    const named = { ...client, group_id: randomUUID(), limits_portal_visibility: false };
    const namedOwn = { ...contact, group_id: randomUUID(), limits_portal_visibility: false };
    await groups().insert([client, contact]);
    await groups().insert([named, namedOwn]);
    await migration.up(db);
    await validation.up(db);
    const scopeOf = async group => (await groups().where({ tenant: group.tenant, group_id: group.group_id }).first()).service_request_scope;
    assert.equal(await scopeOf(client), 'client');
    assert.equal(await scopeOf(contact), 'contact');
    // ticket_scope of a group that does not limit is a filler and is not copied.
    assert.equal(await scopeOf(named), 'contact');
    assert.equal(await scopeOf(namedOwn), 'contact');
    const newGroup = { ...client, group_id: randomUUID() };
    await groups().insert(newGroup);
    assert.equal(await scopeOf(newGroup), 'contact');
    for (const scope of ['contact', 'group', 'client']) {
      await groups().where({ tenant: newGroup.tenant, group_id: newGroup.group_id }).update({ service_request_scope: scope });
      assert.equal(await scopeOf(newGroup), scope);
    }
    await assert.rejects(groups().insert({ ...client, group_id: randomUUID(), service_request_scope: 'invalid' }), { code: '23514' });
    await assert.rejects(groups().insert({ ...client, group_id: randomUUID(), service_request_scope: null }), { code: '23514' });
    const { rows: [column] } = await db.raw(`
      SELECT pg_get_expr(d.adbin, d.adrelid) AS default_value
      FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'client_portal_visibility_groups'::regclass AND a.attname = 'service_request_scope'
    `);
    assert.deepEqual(column, { default_value: "'contact'::text" });
    const { rows: constraints } = await db.raw(`
      SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'client_portal_visibility_groups'::regclass
        AND conname = 'client_portal_visibility_groups_service_request_scope_check'
    `);
    assert.deepEqual(constraints, [{ convalidated: true }]);

    // The portal resolver's read of the members, on the contact's own client only.
    const [member, moved] = [randomUUID(), randomUUID()];
    await db('contacts').insert([
      { tenant: client.tenant, contact_name_id: member, client_id: client.client_id },
      { tenant: client.tenant, contact_name_id: moved, client_id: randomUUID() },
    ]);
    await db('client_portal_visibility_group_contacts').insert(
      [member, moved].map((contact_name_id) => ({ tenant: client.tenant, group_id: named.group_id, contact_name_id })));
    const members = await db('client_portal_visibility_group_contacts as cvgc')
      .join('contacts as c', function joinContacts() {
        this.on('c.tenant', 'cvgc.tenant').andOn('c.contact_name_id', 'cvgc.contact_name_id');
      })
      .where({ 'cvgc.tenant': client.tenant, 'c.client_id': client.client_id })
      .whereIn('cvgc.group_id', [named.group_id, contact.group_id])
      .select('cvgc.group_id', 'cvgc.contact_name_id');
    assert.deepEqual(members, [{ group_id: named.group_id, contact_name_id: member }]);

    await groups().where({ tenant: client.tenant, group_id: client.group_id }).update({ service_request_scope: 'group' });
    await migration.up(db);
    await validation.up(db);
    assert.equal(await scopeOf(client), 'group');
    assert.equal(await scopeOf(contact), 'contact');
    await migration.down(db);
    await migration.up(db);
    assert.equal(await scopeOf(client), 'client');
    console.log('Passed distributed migration, backfill, default, constraint, member read and rerun checks.');
  } finally {
    await db.schema.dropSchemaIfExists(schema, true);
  }
}

verify().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.destroy());
