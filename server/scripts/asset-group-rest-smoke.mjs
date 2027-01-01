// T021. Run this against a running Seattle DEV server using its local Postgres.
// Set ASSET_GROUP_SMOKE_URL, DB_NAME_SERVER, DB_USER_ADMIN and DB_PASSWORD_ADMIN.
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import knex from 'knex';

const { ASSET_GROUP_SMOKE_URL, DB_NAME_SERVER, DB_USER_ADMIN, DB_PASSWORD_ADMIN } = process.env;
if (!ASSET_GROUP_SMOKE_URL || !DB_NAME_SERVER || !DB_USER_ADMIN || !DB_PASSWORD_ADMIN) {
  throw new Error('Set ASSET_GROUP_SMOKE_URL, DB_NAME_SERVER, DB_USER_ADMIN and DB_PASSWORD_ADMIN.');
}
const baseUrl = new URL(ASSET_GROUP_SMOKE_URL);
const ready = await fetch(new URL('/api/readyz', baseUrl), { signal: AbortSignal.timeout(15_000) });
assert.equal(ready.status, 200, 'The review server must already be ready');

const db = knex({
  client: 'pg',
  connection: {
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 5432),
    database: DB_NAME_SERVER,
    user: DB_USER_ADMIN,
    password: DB_PASSWORD_ADMIN,
  },
});

const tenant = randomUUID();
const marker = `asset-group-smoke-${tenant}`;
const user = randomUUID();
const role = randomUUID();
const client = randomUUID();
const excluded = randomUUID();
const allowedAsset = randomUUID();
const deniedAsset = randomUUID();
const spareAsset = randomUUID();
const contact = randomUUID();
const team = randomUUID();
const bundle = randomUUID();
const revision = randomUUID();
const root = '/api/v1/asset-groups';
const tables = [
  'authorization_bundle_assignments', 'authorization_bundle_rules', 'authorization_bundle_revisions',
  'authorization_bundles', 'api_keys', 'asset_history', 'asset_group_contacts', 'asset_group_members',
  'asset_groups', 'asset_assignments', 'asset_associations', 'assets', 'asset_statuses', 'contacts', 'team_members',
  'teams', 'role_permissions', 'user_roles', 'permissions', 'roles', 'clients', 'users', 'tenants',
];

async function seed(trx) {
  const add = (table, values) => trx(table).insert({ tenant, ...values });
  await add('tenants', { client_name: marker, email: `${marker}@example.invalid`, product_code: 'psa' });
  await add('users', {
    user_id: user, username: marker, email: `${marker}@example.invalid`,
    user_type: 'internal', hashed_password: 'fixture-disabled-password', is_inactive: false,
  });
  await add('roles', { role_id: role, role_name: marker, msp: true, client: false });
  await add('user_roles', { user_id: user, role_id: role });
  for (const action of ['read', 'create', 'update', 'delete']) {
    const permission = randomUUID();
    await add('permissions', { permission_id: permission, resource: 'asset', action, msp: true, client: false });
    await add('role_permissions', { permission_id: permission, role_id: role });
  }
  for (const [clientId, label] of [[client, 'visible'], [excluded, 'excluded']]) {
    await add('clients', { client_id: clientId, client_name: `${marker}-${label}` });
  }
  await add('contacts', {
    contact_name_id: contact, client_id: client, full_name: `${marker}-contact`, email: `${marker}@example.invalid`,
  });
  await add('asset_statuses', {
    slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0,
  });
  await add('teams', { team_id: team, team_name: marker, manager_id: user });
  await add('team_members', { team_id: team, user_id: user });
  for (const asset of [allowedAsset, deniedAsset, spareAsset]) {
    await add('assets', {
      asset_id: asset, name: `${marker}-${asset}`, asset_tag: `${asset}`, client_id: client,
      serial_number: `${marker}-${asset}`, asset_type: 'unknown', status: 'active',
    });
  }
  for (const asset of [allowedAsset, spareAsset]) {
    await add('asset_associations', { asset_id: asset, entity_type: 'team', entity_id: team, created_by: user });
  }
  const keys = [];
  for (const label of ['full', 'narrowed']) {
    const secret = randomBytes(32).toString('hex');
    const apiKeyId = randomUUID();
    await add('api_keys', {
      api_key_id: apiKeyId, user_id: user, api_key: createHash('sha256').update(secret).digest('hex'),
      description: `${marker}-${label}`, active: true,
    });
    keys.push({ secret, apiKeyId });
  }
  await add('authorization_bundles', { bundle_id: bundle, bundle_key: marker, name: marker, status: 'active' });
  await add('authorization_bundle_revisions', {
    revision_id: revision, bundle_id: bundle, revision_number: 1, lifecycle_state: 'published',
  });
  await trx('authorization_bundles').where({ tenant, bundle_id: bundle }).update({ published_revision_id: revision });
  for (const [position, action, template_key, config] of [
    [0, 'read', 'selected_clients', { selectedClientIds: [client] }],
    [1, 'update', 'selected_clients', { selectedClientIds: [client] }],
    [2, 'read', 'same_team', {}],
  ]) {
    await add('authorization_bundle_rules', {
      bundle_id: bundle, revision_id: revision, resource_type: 'asset', action,
      template_key, effect: 'narrow', position, config: JSON.stringify(config),
    });
  }
  await add('authorization_bundle_assignments', {
    bundle_id: bundle, target_type: 'api_key', target_id: keys[1].apiKeyId, status: 'active',
  });
  return keys.map((key) => key.secret);
}

async function call(key, path, method = 'GET', body) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: {
      'x-api-key': key, 'x-tenant-id': tenant,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, text: await response.text() };
}

async function success(key, path, method, body) {
  const response = await call(key, path, method, body);
  assert.equal(response.status, 200, `${method ?? 'GET'} ${path.split('?')[0]}`);
  return JSON.parse(response.text).data;
}

async function state() {
  return Promise.all([
    db('asset_groups').where({ tenant }).orderBy('group_id'),
    db('asset_group_members').where({ tenant }).orderBy(['group_id', 'asset_id']),
    db('asset_group_contacts').where({ tenant }).orderBy(['group_id', 'contact_name_id']),
    db('asset_history').where({ tenant }).orderBy('history_id'),
    db('assets').where({ tenant }).orderBy('asset_id'),
  ]);
}

try {
  const [full, narrowed] = await db.transaction(seed);
  assert.equal((await call(randomBytes(32).toString('hex'), `${root}?client_id=${client}`)).status, 401);
  const create = (label, clientId, kind, asset_ids = []) => success(full, root, 'POST', {
    client_id: clientId, name: `${marker}-${label}`, kind, asset_ids,
  });
  const mixed = await create('mixed', client, 'bundle', [allowedAsset, deniedAsset]);
  const visible = await create('visible', client, 'shared_workspace');
  const excludedGroup = await create('excluded', excluded, 'bundle');
  const missing = await call(full, `${root}/${randomUUID()}`);
  assert.equal(missing.status, 404);

  const before = await state();
  assert.deepEqual((await success(narrowed, `${root}?client_id=${client}`)).map((group) => group.group_id), [visible.group_id]);
  assert.deepEqual(await success(narrowed, `${root}?client_id=${excluded}`), []);
  for (const group of [mixed, excludedGroup]) {
    const path = `${root}/${group.group_id}`;
    assert.equal((await success(full, path)).group_id, group.group_id);
    assert.deepEqual(await call(narrowed, path), missing);
    for (const [method, suffix, body] of [
      ['PUT', '', { name: `${marker}-invalid` }],
      ['DELETE', ''],
      ['POST', '/members', { asset_ids: [spareAsset] }],
      ['DELETE', `/members?asset_id=${allowedAsset}`],
      ['POST', '/contacts', { role: 'owner', contact_name_id: contact }],
      ['POST', '/contacts', { role: 'user', contact_name_id: contact }],
      ['DELETE', `/contacts?contact_name_id=${contact}`],
    ]) {
      assert.deepEqual(await call(narrowed, `${path}${suffix}`, method, body), missing);
    }
  }
  assert.deepEqual(await call(narrowed, root, 'POST', {
    client_id: client, name: `${marker}-denied-create`, kind: 'bundle', asset_ids: [spareAsset, deniedAsset],
  }), missing);
  assert.deepEqual(await state(), before);

  const visiblePath = `${root}/${visible.group_id}`;
  const mixedPath = `${root}/${mixed.group_id}`;
  await success(full, visiblePath, 'PUT', { name: `${marker}-renamed` });
  await success(full, `${mixedPath}/contacts`, 'POST', { role: 'owner', contact_name_id: contact });
  await success(full, `${mixedPath}/contacts?contact_name_id=${contact}`, 'DELETE');
  await success(full, `${visiblePath}/members`, 'POST', { asset_ids: [spareAsset] });
  await success(full, `${visiblePath}/contacts`, 'POST', { role: 'user', contact_name_id: contact });
  await success(full, `${visiblePath}/contacts?contact_name_id=${contact}`, 'DELETE');
  await success(full, `${visiblePath}/members?asset_id=${spareAsset}`, 'DELETE');
  await success(full, visiblePath, 'DELETE');
  await success(full, mixedPath, 'DELETE');
  await success(full, `${root}/${excludedGroup.group_id}`, 'DELETE');
} finally {
  try {
    await db.transaction(async (trx) => {
      await trx('authorization_bundles').where({ tenant }).update({ published_revision_id: null });
      for (const table of tables) await trx(table).where({ tenant }).delete();
    });
  } finally {
    try {
      const residual = await Promise.all(tables.map(async (table) => {
        const { count } = await db(table).where({ tenant }).count('* as count').first();
        return [table, Number(count)];
      }));
      assert.deepEqual(residual.filter(([, count]) => count !== 0), [], 'Residual rows for the smoke run tenant');
    } finally {
      await db.destroy();
    }
  }
}
console.log('T021 passed with zero residual fixture rows.');
