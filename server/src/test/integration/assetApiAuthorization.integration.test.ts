import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTestApiKey } from '../e2e/utils/apiTestHelpers';
import type { ScopeConstraint } from '@alga-psa/authorization/kernel';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';

const connection = vi.hoisted(() => ({ db: undefined as Knex | undefined, tenant: '' }));

// The route, API-key validator, RBAC, authorization kernel, and AssetService
// remain real. Only the connection factories point at the disposable DB txn.
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => connection.db!,
  getAdminConnection: async () => connection.db!,
  createTenantKnex: async (tenant?: string) => ({ knex: connection.db!, tenant: tenant ?? connection.tenant }),
}));
vi.mock('@alga-psa/db/admin', async (original) => ({
  ...await original<typeof import('@alga-psa/db/admin')>(),
  getAdminConnection: async () => connection.db!,
}));
vi.mock('@/lib/db/db', async (original) => ({
  ...await original<typeof import('@/lib/db/db')>(),
  getConnection: async () => connection.db!,
}));
vi.mock('../../../../packages/db/src/lib/tenant', async (original) => ({
  ...await original<typeof import('../../../../packages/db/src/lib/tenant')>(),
  createTenantKnex: async () => ({ knex: connection.db!, tenant: connection.tenant }),
}));
vi.mock('@alga-psa/auth', async () => {
  const { ApiKeyService, shouldTouchApiKeyLastUsed } = await import('../../../../packages/auth/src/services/apiKeyService');
  const actual = await vi.importActual<typeof import('@alga-psa/auth')>('@alga-psa/auth');
  return { ...actual, ApiKeyService, shouldTouchApiKeyLastUsed };
});
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('next/server', async () => ({
  ...await import('next/dist/server/web/spec-extension/request'),
  ...await import('next/dist/server/web/spec-extension/response'),
}));

let db: Knex;
let tenant: string;
const cleanupTenants = new Set<string>();
let assetGet: typeof import('../../app/api/v1/assets/route').GET;
let assetPost: typeof import('../../app/api/v1/assets/route').POST;
let assetItemGet: typeof import('../../app/api/v1/assets/[id]/route').GET;
let assetItemPut: typeof import('../../app/api/v1/assets/[id]/route').PUT;
let assetItemDelete: typeof import('../../app/api/v1/assets/[id]/route').DELETE;
let relationshipDelete: typeof import('../../app/api/v1/assets/relationships/[relationshipId]/route').DELETE;
let documentAssociationDelete: typeof import('../../app/api/v1/assets/documents/[associationId]/route').DELETE;
let exportGet: typeof import('../../app/api/v1/assets/export/route').GET;
let searchGet: typeof import('../../app/api/v1/assets/search/route').GET;
let statsGet: typeof import('../../app/api/v1/assets/stats/route').GET;
let bulkUpdate: typeof import('../../app/api/v1/assets/bulk-update/route').PUT;
let bulkStatusUpdate: typeof import('../../app/api/v1/assets/bulk-status/route').PUT;

const table = (name: string) => tenantDb(connection.db!, tenant).table(name);
const schema = (name: string) => tenantDb(db, '__asset_authz_schema__').unscoped(name, 'asset authz integration schema inspection');

async function createCaller(actions: string[]) {
  const userId = randomUUID();
  await table('users').insert({
    tenant, user_id: userId, username: `asset-authz-${userId}`, email: `${userId}@example.test`,
    first_name: 'Asset', last_name: 'Caller', hashed_password: 'not-used', user_type: 'internal', is_inactive: false,
  });
  if (actions.length) {
    const roleId = randomUUID();
    await table('roles').insert({ tenant, role_id: roleId, role_name: `Asset Authz ${roleId}`, msp: true, client: false });
    await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    for (const action of actions) {
      let permission = await table('permissions').where({ resource: 'asset', action }).first('permission_id');
      if (!permission) {
        const permissionId = randomUUID();
        [permission] = await table('permissions').insert({ tenant, permission_id: permissionId, resource: 'asset', action, msp: true, client: false }).returning('permission_id');
      }
      await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id }).onConflict(['tenant', 'role_id', 'permission_id']).ignore();
    }
  }
  const key = await createTestApiKey(connection.db!, userId, tenant, `asset-authz-${userId}`);
  return { userId, apiKey: key.api_key, apiKeyId: key.api_key_id };
}

async function grantBundle(caller: { userId: string; apiKeyId: string }, clientIds: string[], actions = ['read'], redactedFields: string[] = [], constraints: ScopeConstraint[] = [], sameTeam = false) {
  const bundle = await createAuthorizationBundle(connection.db!, { tenant, name: `Asset scope ${randomUUID()}`, actorUserId: caller.userId });
  for (const action of actions) {
    await upsertBundleRule(connection.db!, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'asset', action, templateKey: sameTeam ? 'same_team' : 'selected_clients',
      config: sameTeam ? {} : { selectedClientIds: clientIds, redactedFields, constraints }, actorUserId: caller.userId,
    });
  }
  await publishBundleRevision(connection.db! as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: caller.userId });
  await createBundleAssignment(connection.db!, {
    tenant, bundleId: bundle.bundleId, targetType: 'api_key', targetId: caller.apiKeyId, actorUserId: caller.userId,
  });
}

function request(caller: { apiKey: string }, path: string, method = 'GET', body?: Record<string, unknown>) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { 'x-api-key': caller.apiKey, 'x-tenant-id': tenant, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function invoke(handler: Function, req: NextRequest, params?: Record<string, string>) {
  return handler(req, { params: Promise.resolve(params ?? {}) });
}

async function createAsset(clientId: string, name: string) {
  const assetId = randomUUID();
  await insertTestAssets(connection.db!, { tenant, asset_id: assetId, asset_tag: `TAG-${assetId}`, serial_number: `SER-${assetId}`, name, status: 'active', asset_type: 'workstation', client_id: clientId, created_at: db.fn.now(), updated_at: db.fn.now() });
  return assetId;
}

async function assignTeam(userId: string, assetIds: string[]) {
  const teamId = randomUUID();
  await table('teams').insert({ tenant, team_id: teamId, team_name: 'Authorization fixtures', manager_id: userId });
  await table('team_members').insert({ tenant, team_id: teamId, user_id: userId });
  await table('asset_associations').insert(assetIds.map((asset_id) => ({
    tenant, asset_id, entity_type: 'team', entity_id: teamId, created_by: userId,
  })));
}

const snapshotAssetGroups = async () => ({
  groups: await table('asset_groups').orderBy('group_id'),
  members: await table('asset_group_members').orderBy(['group_id', 'asset_id']),
  // User contacts and bundle owners share this table.
  groupContacts: await table('asset_group_contacts').orderBy(['group_id', 'contact_name_id']),
  contacts: await table('contacts').orderBy('contact_name_id'),
  locations: await table('client_locations').orderBy('location_id'),
  history: await table('asset_history').orderBy('history_id'),
  // Full asset rows include the current assignee and location.
  assets: await table('assets').orderBy('asset_id'),
  assignments: await table('asset_assignments').orderBy('assignment_id'),
  associations: await table('asset_associations').orderBy(['asset_id', 'entity_type', 'entity_id']),
});

const snapshotAudits = () => Promise.all([
  table('asset_audits').orderBy('audit_id'),
  table('asset_audit_items').orderBy(['audit_id', 'asset_id']),
  table('assets').orderBy('asset_id'),
  table('asset_history').orderBy('history_id'),
]);

async function expectMissingGroup(response: Response, missingBody: string, privateValues: readonly string[] = []) {
  expect(response.status).toBe(404);
  const body = await response.text();
  expect(body).toBe(missingBody);
  for (const value of privateValues) expect(body).not.toContain(value);
}

async function expectDeniedGroupMutation(
  mutate: (id: string) => Promise<Response>,
  groupId: string,
  privateValues: readonly string[],
) {
  const missing = await mutate(randomUUID());
  expect(missing.status).toBe(404);
  const before = await snapshotAssetGroups();
  const response = await mutate(groupId);
  const after = await snapshotAssetGroups();
  await expectMissingGroup(response, await missing.text(), privateValues);
  expect(after).toEqual(before);
}

beforeAll(async () => {
  process.env.APP_ENV = process.env.APP_ENV || 'test';
  process.env.DB_NAME_SERVER = process.env.DB_NAME_SERVER || 'test_database';
  process.env.DB_HOST = process.env.DB_HOST || 'localhost';
  process.env.DB_PORT = process.env.DB_PORT || '5432';
  process.env.DB_USER_SERVER = process.env.DB_USER_SERVER || 'app_user';
  process.env.DB_PASSWORD_SERVER = process.env.DB_PASSWORD_SERVER || 'postpass123';
  db = await createTestDbConnection({ runSeeds: false });
  ({ GET: assetGet, POST: assetPost } = await import('../../app/api/v1/assets/route'));
  ({ GET: assetItemGet, PUT: assetItemPut, DELETE: assetItemDelete } = await import('../../app/api/v1/assets/[id]/route'));
  ({ DELETE: relationshipDelete } = await import('../../app/api/v1/assets/relationships/[relationshipId]/route'));
  ({ DELETE: documentAssociationDelete } = await import('../../app/api/v1/assets/documents/[associationId]/route'));
  ({ GET: exportGet } = await import('../../app/api/v1/assets/export/route'));
  ({ GET: searchGet } = await import('../../app/api/v1/assets/search/route'));
  ({ GET: statsGet } = await import('../../app/api/v1/assets/stats/route'));
  ({ PUT: bulkUpdate } = await import('../../app/api/v1/assets/bulk-update/route'));
  ({ PUT: bulkStatusUpdate } = await import('../../app/api/v1/assets/bulk-status/route'));
}, 180_000);

beforeEach(async () => {
  tenant = randomUUID();
  connection.tenant = tenant;
  cleanupTenants.add(tenant);
  const tenantRow = { tenant, company_name: 'Asset authz integration', email: `${tenant}@example.test`, product_code: 'psa', created_at: db.fn.now(), updated_at: db.fn.now() };
  const cols = await schema('tenants').columnInfo();
  if (!('company_name' in cols)) { delete (tenantRow as any).company_name; (tenantRow as any).client_name = 'Asset authz integration'; }
  if (!('product_code' in cols)) delete (tenantRow as any).product_code;
  await tenantDb(db, '__asset_authz_fixture__').unscoped('tenants', 'create API authz tenant').insert(tenantRow);
  connection.db = await db.transaction();
});

afterEach(async () => { await (connection.db as Knex.Transaction)?.rollback(); });
afterAll(async () => {
  for (const id of cleanupTenants) await tenantDb(db, id).unscoped('tenants', 'remove asset authz fixture tenant').where({ tenant: id }).del().catch(() => undefined);
  await db?.destroy();
});

describe('asset API-key authorization through public routes and migrated PostgreSQL schema', () => {
  async function clients() {
    const a = randomUUID(); const b = randomUUID();
    await table('clients').insert([
      { tenant, client_id: a, client_name: `Allowed ${a}` },
      { tenant, client_id: b, client_name: `Denied ${b}` },
    ]);
    return { a, b };
  }

  it('enforces distinct reader, creator, updater, and deleter permissions at authenticated route boundaries', async () => {
    const { a } = await clients();
    const assetId = await createAsset(a, 'Existing asset');
    const noAsset = await createCaller([]);
    expect((await invoke(assetGet, request(noAsset, '/api/v1/assets'))).status).toBe(403);
    expect((await invoke(assetPost, request(noAsset, '/api/v1/assets', 'POST', { name: 'No', asset_tag: 'NO', asset_type: 'workstation', client_id: a }), {})).status).toBe(403);
    expect((await invoke(assetItemGet, request(noAsset, `/api/v1/assets/${assetId}`), { id: assetId })).status).toBe(403);
    expect((await invoke(assetItemPut, request(noAsset, `/api/v1/assets/${assetId}`, 'PUT', { name: 'No' }), { id: assetId })).status).toBe(403);
    expect((await invoke(assetItemDelete, request(noAsset, `/api/v1/assets/${assetId}`, 'DELETE'), { id: assetId })).status).toBe(403);

    const reader = await createCaller(['read']);
    const itemResponse = await invoke(assetItemGet, request(reader, `/api/v1/assets/${assetId}`), { id: assetId });
    expect(itemResponse.status, JSON.stringify(await itemResponse.clone().json())).toBe(200);
    expect((await invoke(assetItemPut, request(reader, `/api/v1/assets/${assetId}`, 'PUT', { name: 'Denied' }), { id: assetId })).status).toBe(403);
    expect((await invoke(assetItemDelete, request(reader, `/api/v1/assets/${assetId}`, 'DELETE'), { id: assetId })).status).toBe(403);
    expect((await invoke(assetPost, request(reader, '/api/v1/assets', 'POST', { name: 'No create', asset_tag: `NO-${randomUUID()}`, asset_type: 'workstation', client_id: a, status: 'active' }))).status).toBe(403);

    const creator = await createCaller(['create']);
    const created = await invoke(assetPost, request(creator, '/api/v1/assets', 'POST', { name: 'Created', asset_tag: `NEW-${randomUUID()}`, asset_type: 'workstation', client_id: a, status: 'active' }));
    expect(created.status, JSON.stringify(await created.clone().json())).toBe(201);
    const createdAssetId = (await created.json()).data.asset_id;
    expect((await invoke(assetItemGet, request(creator, `/api/v1/assets/${createdAssetId}`), { id: createdAssetId })).status).toBe(403);
    expect((await invoke(assetItemPut, request(creator, `/api/v1/assets/${createdAssetId}`, 'PUT', { name: 'No update' }), { id: createdAssetId })).status).toBe(403);

    const updater = await createCaller(['update']);
    expect((await invoke(assetItemGet, request(updater, `/api/v1/assets/${assetId}`), { id: assetId })).status).toBe(403);
    const updated = await invoke(assetItemPut, request(updater, `/api/v1/assets/${assetId}`, 'PUT', { name: 'Updated' }), { id: assetId });
    expect(updated.status).toBe(200);
    expect((await updated.json()).data).toBeNull();
    expect((await table('assets').where({ asset_id: assetId }).first()).name).toBe('Updated');
    const bulkUpdated = await invoke(bulkUpdate, request(updater, '/api/v1/assets/bulk-update', 'PUT', {
      assets: [{ asset_id: assetId, data: { name: 'Bulk updated' } }],
    }));
    expect(bulkUpdated.status).toBe(200);
    expect((await bulkUpdated.json()).data).toBeNull();
    expect((await table('assets').where({ asset_id: assetId }).first()).name).toBe('Bulk updated');
    const statusUpdated = await invoke(bulkStatusUpdate, request(updater, '/api/v1/assets/bulk-status', 'PUT', {
      asset_ids: [assetId], status: 'inactive',
    }));
    expect(statusUpdated.status).toBe(200);
    expect((await statusUpdated.json()).data).toBeNull();
    expect((await table('assets').where({ asset_id: assetId }).first()).status).toBe('inactive');
    expect((await invoke(assetItemDelete, request(updater, `/api/v1/assets/${assetId}`, 'DELETE'), { id: assetId })).status).toBe(403);
    const deleter = await createCaller(['delete']);
    expect((await invoke(assetItemPut, request(deleter, `/api/v1/assets/${createdAssetId}`, 'PUT', { name: 'No update' }), { id: createdAssetId })).status).toBe(403);
    expect((await invoke(assetItemDelete, request(deleter, `/api/v1/assets/${assetId}`, 'DELETE'), { id: assetId })).status).toBe(204);
  }, 180_000);

  it('applies key-specific bundle scope inside list, count, export, and statistics queries', async () => {
    const { a, b } = await clients();
    const allowedId = await createAsset(a, 'Allowed asset');
    const deniedId = await createAsset(b, 'Denied asset');
    const caller = await createCaller(['read']);
    await grantBundle(caller, [a]);
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const listed = await invoke(assetGet, request(caller, '/api/v1/assets?limit=50'));
      const listBody = await listed.json();
      expect(listBody.data.map((row: any) => row.asset_id)).toContain(allowedId);
      expect(listBody.data.map((row: any) => row.asset_id)).not.toContain(deniedId);
      expect(listBody.pagination.total).toBe(1);
      const searched = await invoke(searchGet, request(caller, '/api/v1/assets/search?query=asset'));
      const searchPayload = JSON.stringify(await searched.json());
      expect(searchPayload).toContain(allowedId);
      expect(searchPayload).not.toContain(deniedId);
      const exported = await invoke(exportGet, request(caller, '/api/v1/assets/export?format=json'));
      const exportBody = JSON.stringify(await exported.json());
      expect(exportBody).toContain(allowedId);
      expect(exportBody).not.toContain(deniedId);
      const stats = await invoke(statsGet, request(caller, '/api/v1/assets/stats'));
      expect((await stats.json()).data.total_assets).toBe(1);
    } finally { globalThis.__algaAuthorizationKernelSingleton = previousKernel; }
  }, 180_000);

  it('T002 uses explicit client constraints for asset list counts and by-id visibility', async () => {
    const { a, b } = await clients();
    const allowed = await createAsset(a, 'Visible asset');
    const hidden = await createAsset(b, 'Hidden asset');
    const caller = await createCaller(['read']);
    await grantBundle(caller, [a, b], ['read'], [], [{ field: 'client_id', operator: 'eq', value: a }]);
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const list = await invoke(assetGet, request(caller, '/api/v1/assets'));
      expect(list.status).toBe(200);
      const body = await list.json();
      expect(body.data.map((row: { asset_id: string }) => row.asset_id)).toEqual([allowed]);
      expect(body.pagination.total).toBe(1);
      expect(JSON.stringify(body)).not.toContain('Hidden asset');
      for (const [id, status] of [[allowed, 200], [hidden, 404], [randomUUID(), 404]] as const) {
        expect((await invoke(assetItemGet, request(caller, `/api/v1/assets/${id}`), { id })).status).toBe(status);
      }
    } finally {
      globalThis.__algaAuthorizationKernelSingleton = previousKernel;
    }
  });

  it('F009 keeps relationship constraints in parity across list, detail and counts', async () => {
    const { a } = await clients();
    const allowed = await createAsset(a, 'In scope');
    const partial = await createAsset(a, 'Partial relationship');
    const absent = await createAsset(a, 'No relationship');
    const caller = await createCaller(['read']);
    const first = randomUUID();
    const second = randomUUID();
    const team = randomUUID();
    for (const [asset_id, entity_type, entity_id, created_at] of [
      [allowed, 'user', second, '2026-01-02'],
      [allowed, 'user', first, '2026-01-01'],
      [allowed, 'team', team, '2026-01-01'],
      [partial, 'user', second, '2026-01-01'],
      [partial, 'team', team, '2026-01-01'],
    ]) {
      await table('asset_associations').insert({ tenant, asset_id, entity_type, entity_id, created_at, created_by: caller.userId });
    }
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    const previous = globalThis.__algaAuthorizationKernelSingleton;
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const cases: Array<[ScopeConstraint, string[]]> = [
        [{ field: 'owner_user_id', operator: 'eq', value: first }, [allowed]],
        [{ field: 'ownerUserId', operator: 'in', value: [second] }, [partial]],
        [{ field: 'assigned_user_ids', operator: 'eq', value: [second, first] }, [allowed]],
        [{ field: 'assignedUserIds', operator: 'in', value: [first, [second], []] }, [partial, absent]],
        [{ field: 'assigned_user_ids', operator: 'eq', value: [first, first] }, []],
        [{ field: 'team_ids', operator: 'eq', value: [team] }, [allowed, partial]],
        [{ field: 'teamIds', operator: 'in', value: [[], [randomUUID()]] }, [absent]],
      ];
      for (const [constraint, expected] of cases) {
        const key = await createTestApiKey(connection.db!, caller.userId, tenant);
        const scoped = { ...caller, apiKey: key.api_key, apiKeyId: key.api_key_id };
        await grantBundle(scoped, [a], ['read'], [], [constraint]);
        const list = await invoke(assetGet, request(scoped, '/api/v1/assets'));
        expect(list.status).toBe(200);
        const body = await list.json();
        expect(body.data.map((row: { asset_id: string }) => row.asset_id).sort()).toEqual(expected.slice().sort());
        expect(body.pagination.total).toBe(expected.length);
        for (const id of [allowed, partial, absent]) {
          expect((await invoke(assetItemGet, request(scoped, `/api/v1/assets/${id}`), { id })).status)
            .toBe(expected.includes(id) ? 200 : 404);
        }
      }
    } finally {
      globalThis.__algaAuthorizationKernelSingleton = previous;
    }
  }, 30_000);

  it('T014 paginates across batches of audits with repeated assets and mixed visibility', async () => {
    const { a } = await clients();
    const visible = await createAsset(a, 'Visible');
    const hidden = await createAsset(a, 'Hidden');
    const caller = await createCaller(['read']);
    await assignTeam(caller.userId, [visible]);
    await grantBundle(caller, [a], ['read'], [], [], true);
    const audits = await import('../../app/api/v1/asset-audits/route');
    const fixture = Array.from({ length: 405 }, () => randomUUID()).sort().reverse();
    await table('asset_audits').insert(fixture.map((audit_id) => ({
      tenant, audit_id, client_id: a, started_by: caller.userId, started_at: '2026-01-01T01:01:01.123456Z',
      expected_count: 3,
    })));
    await table('asset_audit_items').insert(fixture.flatMap((audit_id, index) => [
      { tenant, audit_id, asset_id: visible, result: 'expected' },
      ...index % 3 === 0 ? [{ tenant, audit_id, asset_id: hidden, result: 'expected' }] : [],
    ]));
    // One visible audit spans several item batches, with a hidden item ordered
    // last. That audit must still disappear from its page and the total.
    const extraAudit = fixture[1];
    const extraAssets = Array.from({ length: 510 }, () => randomUUID()).sort();
    await insertTestAssets(connection.db!, extraAssets.map((asset_id) => ({
      tenant, asset_id, client_id: a, asset_tag: `TAG-${asset_id}`, name: 'Batch asset', asset_type: 'workstation', status: 'active',
    })));
    const { team_id } = await table('team_members').where({ user_id: caller.userId }).first('team_id');
    await table('asset_associations').insert(extraAssets.slice(0, -1).map((asset_id) => ({
      tenant, asset_id, entity_id: team_id, entity_type: 'team', created_by: caller.userId,
    })));
    await table('asset_audit_items').insert(extraAssets.map((asset_id) => ({
      tenant, audit_id: extraAudit, asset_id, result: 'expected',
    })));
    const expected = fixture.filter((id, index) => index % 3 !== 0 && id !== extraAudit);
    const queries: Array<{ sql: string; bindings: unknown[] }> = [];
    const capture = (query: { sql: string; bindings: unknown[] }) => queries.push(query);
    connection.db!.on('query', capture);
    try {
      const res = await invoke(audits.GET, request(caller, '/api/v1/asset-audits?page=2&limit=99'));
      expect(res.status).toBe(200);
      const { data, pagination } = await res.json();
      expect(pagination.total).toBe(expected.length);
      expect(data.map((row: { audit_id: string }) => row.audit_id)).toEqual(expected.slice(99, 198));
      const associations = queries.filter(({ sql }) => /from "asset_associations".*where .*"asset_id" in/i.test(sql));
      expect(associations.length).toBeGreaterThan(1);
      for (const { bindings } of associations) {
        expect(bindings.length).toBeLessThanOrEqual(501);
        expect(new Set(bindings).size).toBe(bindings.length);
      }
    } finally {
      connection.db!.removeListener('query', capture);
    }
  }, 30_000);

  it('T014 requires explicit unexpected marks and preserves scoped registration', async () => {
    const { a, b } = await clients();
    const existing = await createAsset(a, 'Existing device');
    const hidden = await createAsset(b, 'Other client device');
    const full = await createCaller(['read', 'update']);
    const audits = await import('../../app/api/v1/asset-audits/route');
    const items = await import('../../app/api/v1/asset-audits/[id]/items/route');
    const base = '/api/v1/asset-audits';
    const started = await invoke(audits.POST, request(full, base, 'POST', { client_id: a }));
    expect(started.status).toBe(201);
    const { data: audit } = await started.json();
    const id = audit.audit_id;
    // Device existed before the run and was left out of its snapshot.
    await table('asset_audit_items').where({ audit_id: id, asset_id: existing }).delete();
    await table('asset_audits').where({ audit_id: id }).update({ expected_count: 0 });
    await table('assets').where({ asset_id: existing }).update({ created_at: '2026-01-01' });
    const registered = await createAsset(a, 'Registered device');
    const mark = (
      asset_id: string,
      method: string,
      result?: 'present' | 'unexpected',
      caller = full,
    ) => invoke(items.POST, request(caller, `${base}/${id}/items`, 'POST', { asset_id, method, result }), { id });
    const expectMissingItem = async (attempt: () => Promise<Response>) => {
      const before = await snapshotAudits();
      const response = await attempt();
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Audit item not found' } });
      expect(await snapshotAudits()).toEqual(before);
    };

    await expectMissingItem(() => mark(existing, 'scan'));
    await expectMissingItem(() => mark(existing, 'manual', 'present'));
    await expectMissingItem(() => mark(existing, 'register'));
    await expectMissingItem(() => mark(registered, 'scan'));
    await expectMissingItem(() => mark(hidden, 'register'));
    await expectMissingItem(() => mark(randomUUID(), 'scan', 'unexpected'));

    const restricted = await createCaller(['read', 'update']);
    await grantBundle(restricted, [a], ['read']);
    await grantBundle(restricted, [a], ['update'], [], [], true);
    await expectMissingItem(() => mark(hidden, 'scan', 'unexpected', restricted));
    await expectMissingItem(() => mark(existing, 'scan', 'unexpected', restricted));
    await expectMissingItem(() => mark(registered, 'register', 'present', restricted));

    // The same explicit payload is supported for older and current clients.
    const added = await mark(existing, 'scan', 'unexpected');
    expect(added.status).toBe(200);
    expect((await added.json()).data).toMatchObject({
      expected_count: 0, present_count: 0, unexpected_count: 1,
      items: [{ asset_id: existing, method: 'scan', result: 'unexpected' }],
    });
    const afterAdd = await snapshotAudits();
    expect((await mark(existing, 'scan', 'unexpected')).status).toBe(200);
    expect(await snapshotAudits()).toEqual(afterAdd);
    const result = await mark(registered, 'register', 'present');
    expect(result.status).toBe(200);
    expect((await result.json()).data).toMatchObject({
      expected_count: 1, present_count: 1, unexpected_count: 1,
    });
    const persisted = await table('asset_audit_items').where({ audit_id: id }).select('asset_id', 'method', 'result');
    expect(persisted).toHaveLength(2);
    expect(persisted).toEqual(expect.arrayContaining([
      { asset_id: existing, method: 'scan', result: 'unexpected' },
      { asset_id: registered, method: 'register', result: 'present' },
    ]));
  });

  it.each(['cancel', 'unmark'] as const)(
    'T014 conceals missing or restricted records on %s and preserves persisted state',
    async (operation) => {
      const { a } = await clients();
      const allowed = await createAsset(a, 'Team device');
      const denied = await createAsset(a, 'Other team device');
      const full = await createCaller(['read', 'update']);
      const restricted = await createCaller(['read', 'update']);
      await assignTeam(restricted.userId, [allowed]);
      await grantBundle(restricted, [], ['update'], [], [], true);
      const readerKey = await createTestApiKey(connection.db!, restricted.userId, tenant);
      const reader = { ...restricted, apiKey: readerKey.api_key, apiKeyId: readerKey.api_key_id };
      await grantBundle(reader, [], ['read'], [], [], true);

      const audits = await import('../../app/api/v1/asset-audits/route');
      const details = await import('../../app/api/v1/asset-audits/[id]/route');
      const items = await import('../../app/api/v1/asset-audits/[id]/items/route');
      const item = await import('../../app/api/v1/asset-audits/[id]/items/[assetId]/route');
      const cancel = await import('../../app/api/v1/asset-audits/[id]/cancel/route');
      const base = '/api/v1/asset-audits';
      const started = await invoke(audits.POST, request(full, base, 'POST', { client_id: a }));
      expect(started.status).toBe(201);
      const { audit_id: id } = (await started.json()).data;
      expect((await invoke(items.POST, request(full, `${base}/${id}/items`, 'POST', { asset_id: denied }), { id })).status)
        .toBe(200);

      const mutate = (caller: typeof full, auditId = id, assetId = denied) => operation === 'cancel'
        ? invoke(cancel.POST, request(caller, `${base}/${auditId}/cancel`, 'POST'), { id: auditId })
        : invoke(item.DELETE, request(caller, `${base}/${auditId}/items/${assetId}`, 'DELETE'), { id: auditId, assetId });
      const denial = async (attempt: () => Promise<Response>) => {
        const before = await snapshotAudits();
        const response = await attempt();
        expect(response.status).toBe(404);
        expect(await snapshotAudits()).toEqual(before);
        return response.text();
      };

      const missingAudit = await denial(() => mutate(reader, randomUUID()));
      expect(await denial(() => mutate(reader))).toBe(missingAudit);
      expect((await invoke(details.GET, request(restricted, `${base}/${id}`), { id })).status).toBe(200);
      const missingTarget = operation === 'cancel'
        ? missingAudit
        : await denial(() => mutate(restricted, id, randomUUID()));
      expect(await denial(() => mutate(restricted))).toBe(missingTarget);

      const assetsBefore = await table('assets').orderBy('asset_id');
      const historyBefore = await table('asset_history').orderBy('history_id');
      expect((await mutate(full)).status).toBe(200);
      expect(await table('asset_audits').where({ audit_id: id }).first()).toMatchObject({
        status: operation === 'cancel' ? 'cancelled' : 'in_progress',
        expected_count: 2, present_count: operation === 'cancel' ? 1 : 0,
        missing_count: 0, unexpected_count: 0, completed_at: null, updated_at: expect.any(Date),
      });
      expect(await table('asset_audit_items').where({ audit_id: id, asset_id: denied }).first()).toMatchObject(
        operation === 'cancel'
          ? { result: 'present', method: 'manual', marked_at: expect.any(Date), marked_by: full.userId }
          : { result: 'expected', method: null, marked_at: null, marked_by: null },
      );
      expect(await table('assets').orderBy('asset_id')).toEqual(assetsBefore);
      expect(await table('asset_history').orderBy('history_id')).toEqual(historyBefore);
    },
    30_000,
  );

  it.each(['selected_clients', 'same_team'] as const)(
    'T004/T011 enforces key-specific %s custody updates while preserving read access',
    async (scope) => {
      const { a, b } = await clients();
      const allowed = await createAsset(a, 'Custody allowed');
      const deniedClient = scope === 'same_team' ? a : b;
      const denied = await createAsset(deniedClient, 'Custody read-only');
      const full = await createCaller(['read', 'update']);
      const key = await createTestApiKey(connection.db!, full.userId, tenant);
      const narrow = { ...full, apiKey: key.api_key, apiKeyId: key.api_key_id };
      if (scope === 'same_team') {
        await assignTeam(full.userId, [allowed]);
        await grantBundle(narrow, [], ['update'], [], [], true);
      } else {
        await grantBundle(narrow, [a], ['update']);
      }

      const routes = await import('../../app/api/v1/assets/[id]/custody/route');
      const events = await import('../../app/api/v1/assets/[id]/custody/events/route');
      const locationId = randomUUID();
      await table('stock_locations').insert({
        tenant, location_id: locationId, name: 'Test bench', location_type: 'office', is_active: true,
      });
      const get = (id: string, caller = narrow) =>
        invoke(routes.GET, request(caller, `/api/v1/assets/${id}/custody`), { id });
      const open = (id: string, caller = narrow) =>
        invoke(routes.POST, request(caller, `/api/v1/assets/${id}/custody`, 'POST', {
          purpose: 'repair', location_id: locationId,
        }), { id });
      const record = (id: string, caller = narrow) =>
        invoke(events.POST, request(caller, `/api/v1/assets/${id}/custody/events`, 'POST', {
          event_type: 'returned',
        }), { id });

      const snapshot = async () => ({
        assets: await table('assets').orderBy('asset_id'),
        episodes: await table('asset_custody').orderBy('custody_id'),
        events: await table('asset_custody_events').orderBy('event_id'),
        documentAssociations: await table('document_associations').orderBy('association_id'),
        history: await table('asset_history').orderBy('history_id'),
        rmaCases: await table('rma_cases').orderBy('rma_id'),
        rmaEvents: await table('rma_events').orderBy('event_id'),
        apiKeys: await table('api_keys').select('api_key_id', 'last_used_at', 'updated_at').orderBy('api_key_id'),
      });
      const expectUnchanged = async (mutate: () => Promise<Response>, status: number, label: string) => {
        const before = await snapshot();
        const response = await mutate();
        const after = await snapshot();
        expect(response.status, label).toBe(status);
        expect(after, label).toEqual(before);
        return response;
      };
      const errorEnvelope = async (response: Response) => {
        const body = await response.json();
        // Each REST response carries its own request timestamp.
        expect(body.meta.timestamp).toEqual(expect.any(String));
        body.meta.timestamp = '<timestamp>';
        return { body, contentType: response.headers.get('content-type') };
      };
      const expectOpened = async (id: string, caller: typeof full, clientId: string) => {
        const response = await open(id, caller);
        expect(response.status).toBe(201);
        const { data } = await response.json();
        const episode = await table('asset_custody').where({ asset_id: id }).first();
        expect(episode).toMatchObject({
          custody_id: data.custody.custody_id, client_id: clientId, location_id: locationId,
          opened_by: full.userId, purpose: 'repair', state: 'in_office', closed_at: null,
        });
        expect(await table('asset_custody_events').where({ asset_id: id })).toMatchObject([{
          event_id: data.event.event_id, custody_id: episode.custody_id, event_type: 'received',
          actor_user_id: full.userId, to_location_id: locationId,
        }]);
        return episode.custody_id as string;
      };
      const expectReturned = async (id: string, caller: typeof full, custodyId: string) => {
        const response = await record(id, caller);
        expect(response.status).toBe(201);
        const { data } = await response.json();
        const episode = await table('asset_custody').where({ asset_id: id }).first();
        expect(episode).toMatchObject({
          custody_id: custodyId, state: 'closed', closed_by: full.userId, close_reason: 'returned_to_client',
        });
        expect(episode.closed_at).toBeInstanceOf(Date);
        const persistedEvents = await table('asset_custody_events').where({ asset_id: id })
          .orderBy(['occurred_at', 'event_type']);
        expect(persistedEvents).toMatchObject([
          { custody_id: custodyId, event_type: 'received' },
          { event_id: data.event.event_id, custody_id: custodyId, event_type: 'returned', actor_user_id: full.userId },
        ]);
      };

      // Successful reads also initialize the API keys' throttled last-used timestamps.
      for (const id of [allowed, denied]) {
        const response = await get(id);
        expect(response.status).toBe(200);
        expect((await response.json()).data).toMatchObject({ open: null, episodes: [], events: [] });
      }
      expect((await get(denied, full)).status).toBe(200);
      const reader = await createCaller(['read']);
      expect((await get(denied, reader)).status).toBe(200);
      await expectUnchanged(() => open(denied, reader), 403, 'missing coarse update permission');

      const missing = randomUUID();
      const missingOpen = await errorEnvelope(await expectUnchanged(() => open(missing), 404, 'open on a missing asset'));
      const missingEvent = await errorEnvelope(await expectUnchanged(() => record(missing), 404, 'event on a missing asset'));
      const expectConcealed = async (mutate: () => Promise<Response>, label: string, missingEnvelope: typeof missingOpen) => {
        const deniedResponse = await expectUnchanged(mutate, 404, label);
        expect(await errorEnvelope(deniedResponse), label).toEqual(missingEnvelope);
      };
      await expectConcealed(() => open(denied), 'denied open', missingOpen);
      await expectConcealed(() => record(denied), 'denied event before open', missingEvent);

      const allowedEpisode = await expectOpened(allowed, narrow, a);
      const deniedEpisode = await expectOpened(denied, full, deniedClient);
      const readable = await get(denied);
      expect(readable.status).toBe(200);
      expect((await readable.json()).data.open.custody_id).toBe(deniedEpisode);
      await expectConcealed(() => open(denied), 'denied open with an existing episode', missingOpen);
      await expectConcealed(() => record(denied), 'denied event after open', missingEvent);

      await expectReturned(allowed, narrow, allowedEpisode);
      await expectReturned(denied, full, deniedEpisode);
    },
    30_000,
  );

  it('T014 filters audit snapshots and rejects a narrowed completion without touching history or assets', async () => {
    const { a } = await clients();
    const allowed = await createAsset(a, 'Visible audit device');
    const denied = await createAsset(a, 'Hidden audit device');
    const full = await createCaller(['read', 'update']);
    await assignTeam(full.userId, [allowed]);
    const key = await createTestApiKey(connection.db!, full.userId, tenant);
    const narrow = { ...full, apiKey: key.api_key, apiKeyId: key.api_key_id };
    await grantBundle(narrow, [a], ['update'], [], [], true);
    const audits = await import('../../app/api/v1/asset-audits/route');
    const details = await import('../../app/api/v1/asset-audits/[id]/route');
    const items = await import('../../app/api/v1/asset-audits/[id]/items/route');
    const completion = await import('../../app/api/v1/asset-audits/[id]/complete/route');
    const base = '/api/v1/asset-audits';
    const start = (caller: typeof full) => invoke(audits.POST, request(caller, base, 'POST', { client_id: a }));
    const mark = (id: string, asset_id: string, caller = narrow) =>
      invoke(items.POST, request(caller, `${base}/${id}/items`, 'POST', { asset_id }), { id });
    const complete = (id: string, caller = narrow) =>
      invoke(completion.POST, request(caller, `${base}/${id}/complete`, 'POST'), { id });
    const list = (caller: typeof full) => invoke(audits.GET, request(caller, base));
    const detail = (caller: typeof full, id: string) =>
      invoke(details.GET, request(caller, `${base}/${id}`), { id });
    const expectAuditDenial = async (operation: string, attempt: () => Promise<Response>, status: 403 | 404, message: string) => {
      const before = await snapshotAudits();
      const response = await attempt();
      const after = await snapshotAudits();
      expect(response.status, operation).toBe(status);
      expect(after, operation).toEqual(before);
      // Compare the entire envelope to exclude device metadata, item details and counts.
      const error = { message, code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND' };
      const timestamp = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(await response.json(), operation).toEqual(status === 403
        ? { success: false, error, meta: { timestamp, version: '1.0.0' } }
        : { error });
    };
    const reader = await createCaller(['read']);
    const writer = await createCaller(['update']);
    const cannotUpdate = 'Permission denied: Cannot update asset';
    const cannotRead = 'Permission denied: Cannot read asset';
    await expectAuditDenial('read-only start', () => start(reader), 403, cannotUpdate);
    await expectAuditDenial('update-only start', () => start(writer), 403, cannotRead);
    const old = await start(full);
    expect(old.status).toBe(201);
    const oldId = (await old.json()).data.audit_id;
    for (const [scope, caller, message] of [['read-only', reader, cannotUpdate], ['update-only', writer, cannotRead]] as const) {
      await expectAuditDenial(`${scope} mark`, () => mark(oldId, allowed, caller), 403, message);
      await expectAuditDenial(`${scope} complete`, () => complete(oldId, caller), 403, message);
    }
    await expectAuditDenial('update-only list', () => list(writer), 403, cannotRead);
    await expectAuditDenial('update-only detail', () => detail(writer, oldId), 403, cannotRead);

    const fullAuditSummary = {
      audit_id: oldId, client_id: a, status: 'in_progress',
      expected_count: 2, present_count: 0, missing_count: 0, unexpected_count: 0,
    };
    const expectedItem = (assetId: string, name: string) => expect.objectContaining({
      asset_id: assetId, client_id: a, asset_name: name, asset_tag: `TAG-${assetId}`,
      serial_number: `SER-${assetId}`, result: 'expected', method: null, marked_at: null,
    });
    const readerList = await list(reader);
    expect(readerList.status).toBe(200);
    expect(await readerList.json()).toMatchObject({
      data: [fullAuditSummary],
      pagination: { page: 1, limit: 25, total: 1, totalPages: 1 },
    });
    const readerDetail = await detail(reader, oldId);
    expect(readerDetail.status).toBe(200);
    expect(await readerDetail.json()).toMatchObject({
      data: {
        ...fullAuditSummary,
        items: [expectedItem(denied, 'Hidden audit device'), expectedItem(allowed, 'Visible audit device')],
      },
    });

    const filtered = await start(narrow);
    expect(filtered.status).toBe(201);
    const { data } = await filtered.json();
    expect(data.expected_count).toBe(1);
    expect(data.items.map((row: { asset_id: string }) => row.asset_id)).toEqual([allowed]);

    await expectAuditDenial('mark in mixed-scope audit', () => mark(oldId, denied), 404, 'Audit item not found');
    await expectAuditDenial('mark outside snapshot', () => mark(data.audit_id, denied), 404, 'Audit item not found');
    await expectAuditDenial('complete mixed-scope audit', () => complete(oldId), 404, 'Audit not found');
    expect((await mark(data.audit_id, allowed)).status).toBe(200);
    expect((await complete(data.audit_id)).status).toBe(200);

    const readKey = await createTestApiKey(connection.db!, full.userId, tenant);
    const scopedReader = { ...full, apiKey: readKey.api_key, apiKeyId: readKey.api_key_id };
    await grantBundle(scopedReader, [a], ['read'], [], [], true);
    const listed = await list(scopedReader);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      data: [{ audit_id: data.audit_id, expected_count: 1, present_count: 1, missing_count: 0, unexpected_count: 0 }],
      pagination: { total: 1, totalPages: 1 },
    });
    await expectAuditDenial('read-key narrowed detail', () => detail(scopedReader, oldId), 404, 'Audit not found');
    await expectAuditDenial('read-key narrowed mark', () => mark(oldId, denied, scopedReader), 404, 'Audit not found');

    expect((await mark(oldId, allowed, full)).status).toBe(200);
    const completed = await complete(oldId, full);
    expect(completed.status).toBe(200);
    expect(await table('asset_audits').where({ audit_id: oldId }).first()).toMatchObject({
      status: 'completed', completed_at: expect.any(Date),
      expected_count: 2, present_count: 1, missing_count: 1, unexpected_count: 0,
    });
    expect(await table('asset_audit_items').where({ audit_id: oldId }).select('asset_id', 'result').orderBy('result'))
      .toEqual([{ asset_id: denied, result: 'missing' }, { asset_id: allowed, result: 'present' }]);
    expect(await table('assets').where({ asset_id: denied }).first()).toMatchObject({
      last_audited_at: expect.any(Date), last_audit_result: 'missing',
    });
  }, 30_000);

  it('T005/T007/T008/T015–T020 enforce full-group REST authorization and conceal every record denial', async () => {
    const { a, b } = await clients();
    const allowed = await createAsset(a, 'Allowed member');
    const denied = await createAsset(a, 'Hidden member');
    const spare = await createAsset(a, 'Spare member');
    const full = await createCaller(['create', 'read', 'update', 'delete']);
    await assignTeam(full.userId, [allowed, spare]);
    const scopedKey = await createTestApiKey(connection.db!, full.userId, tenant);
    const scoped = { ...full, apiKey: scopedKey.api_key, apiKeyId: scopedKey.api_key_id };
    await grantBundle(scoped, [a], ['read', 'update']);
    await grantBundle(scoped, [], ['read'], [], [], true);
    const updateKey = await createTestApiKey(connection.db!, full.userId, tenant);
    const readOnlyMember = { ...full, apiKey: updateKey.api_key, apiKeyId: updateKey.api_key_id };
    await grantBundle(readOnlyMember, [], ['update'], [], [], true);
    const emptyKey = await createTestApiKey(connection.db!, full.userId, tenant);
    const readOnlyClient = { ...full, apiKey: emptyKey.api_key, apiKeyId: emptyKey.api_key_id };
    await grantBundle(readOnlyClient, [a], ['update']);

    const groupRoot = await import('../../app/api/v1/asset-groups/route');
    const groupDetail = await import('../../app/api/v1/asset-groups/[id]/route');
    const contacts = await import('../../app/api/v1/asset-groups/[id]/contacts/route');
    const members = await import('../../app/api/v1/asset-groups/[id]/members/route');
    const root = '/api/v1/asset-groups';
    const contact = randomUUID();
    await table('contacts').insert({ tenant, contact_name_id: contact, client_id: a, full_name: 'Fixture contact', email: 'fixture@example.test' });
    const create = (name: string, client_id: string, asset_ids: string[] = [], caller = full, kind = 'bundle') =>
      invoke(groupRoot.POST, request(caller, root, 'POST', { name, client_id, asset_ids, kind }));
    const visibleResponse = await create('Visible group', a);
    const mixedResponse = await create('Hidden mixed group', a, [allowed, denied]);
    const emptyResponse = await create('Hidden empty group', b);
    const workspaceResponse = await create('Hidden workspace', b, [], full, 'shared_workspace');
    for (const response of [visibleResponse, mixedResponse, emptyResponse, workspaceResponse]) expect(response.status).toBe(200);
    const visible = (await visibleResponse.json()).data.group_id;
    const mixed = (await mixedResponse.json()).data.group_id;
    const hidden = (await emptyResponse.json()).data.group_id;
    const workspace = (await workspaceResponse.json()).data.group_id;
    const foreignTenant = randomUUID();
    const foreignClient = randomUUID();
    const foreignGroup = randomUUID();
    const trx = connection.db!;
    const tenantRow = { tenant: foreignTenant, email: `${foreignTenant}@example.test`, product_code: 'psa' };
    const tenantName = 'company_name' in await schema('tenants').columnInfo() ? 'company_name' : 'client_name';
    await trx('tenants').insert({ ...tenantRow, [tenantName]: 'Foreign fixture tenant' });
    await tenantDb(trx, foreignTenant).table('clients').insert({ tenant: foreignTenant, client_id: foreignClient, client_name: 'Foreign fixture client' });
    await tenantDb(trx, foreignTenant).table('asset_groups').insert({
      tenant: foreignTenant, group_id: foreignGroup, client_id: foreignClient, name: 'Foreign fixture group', kind: 'bundle',
    });
    const missing = randomUUID();

    const call = (
      handler: Function, method: string, id: string, caller: typeof full, suffix = '', body?: Record<string, unknown>,
    ) => invoke(handler, request(caller, `${root}/${id}${suffix}`, method, body), { id });
    const baseline = await call(groupDetail.GET, 'GET', missing, full);
    expect(baseline.status).toBe(404);
    const absentBody = await baseline.text();
    const expectHidden = async (reply: Promise<Response>) => expectMissingGroup(await reply, absentBody);
    const list = (caller: typeof full, client: string) => invoke(groupRoot.GET, request(caller, `${root}?client_id=${client}`));
    const scopedList = await (await list(scoped, a)).json();
    expect(scopedList.data.map((row: { group_id: string }) => row.group_id)).toEqual([visible]);
    expect(JSON.stringify(scopedList)).not.toContain('Hidden mixed group');
    expect((await (await list(scoped, b)).json()).data).toEqual([]);
    expect((await call(groupDetail.GET, 'GET', visible, scoped)).status).toBe(200);
    expect((await call(groupDetail.GET, 'GET', mixed, full)).status).toBe(200);
    await expectHidden(call(groupDetail.GET, 'GET', mixed, scoped));
    await expectHidden(call(groupDetail.GET, 'GET', hidden, scoped));
    const noRead = await createCaller(['update']);
    expect((await list(noRead, a)).status).toBe(403);
    expect((await call(groupDetail.GET, 'GET', visible, noRead)).status).toBe(403);

    expect((await call(contacts.POST, 'POST', mixed, full, '/contacts', { role: 'owner', contact_name_id: contact })).status).toBe(200);
    await expectHidden(call(groupDetail.GET, 'GET', foreignGroup, full));
    await expectHidden(call(groupDetail.DELETE, 'DELETE', foreignGroup, full));
    expect((await (await list(full, foreignClient)).json()).data).toEqual([]);
    const before = await snapshotAssetGroups();
    const sql: string[] = [];
    const recordQuery = (event: { sql: string }) => sql.push(event.sql);
    const mismatch = randomUUID();
    trx.on('query', recordQuery);
    try {
      await expectHidden(call(contacts.DELETE, 'DELETE', mixed, scoped, `/contacts?contact_name_id=${mismatch}`));
    } finally {
      trx.removeListener('query', recordQuery);
    }
    expect(sql.some((query) => /select "kind" from "asset_groups"|from "asset_group_contacts"/i.test(query))).toBe(false);
    expect((await call(contacts.DELETE, 'DELETE', mixed, full, `/contacts?contact_name_id=${mismatch}`)).status).toBe(400);

    const assertMutationsHidden = async (id: string, caller: typeof full, role: 'owner' | 'user') => {
      await expectHidden(call(groupDetail.PUT, 'PUT', id, caller, '', { name: 'Denied update', kind: 'shared_workspace' }));
      await expectHidden(call(groupDetail.DELETE, 'DELETE', id, caller));
      await expectHidden(call(members.POST, 'POST', id, caller, '/members', { asset_ids: [spare] }));
      await expectHidden(call(members.POST, 'POST', id, caller, '/members', { asset_ids: [denied, randomUUID()] }));
      await expectHidden(call(members.DELETE, 'DELETE', id, caller, `/members?asset_id=${randomUUID()}`));
      await expectHidden(call(members.DELETE, 'DELETE', id, caller, `/members?asset_id=${allowed}`));
      await expectHidden(call(contacts.POST, 'POST', id, caller, '/contacts', { role, contact_name_id: contact }));
      await expectHidden(call(contacts.DELETE, 'DELETE', id, caller, `/contacts?contact_name_id=${contact}`));
    };
    await assertMutationsHidden(mixed, scoped, 'owner');
    await assertMutationsHidden(mixed, readOnlyMember, 'owner');
    await assertMutationsHidden(hidden, readOnlyClient, 'owner');
    await assertMutationsHidden(workspace, readOnlyClient, 'user');
    await expectHidden(create('Denied client', b, [], scoped));
    await expectHidden(create('Denied empty write', b, [], readOnlyClient));
    await expectHidden(create('Denied mixed create', a, [spare, denied], scoped));
    await expectHidden(create('Denied mixed update', a, [spare, denied], readOnlyMember));
    await expectHidden(create('Missing supplied member', a, [spare, randomUUID()], scoped));
    await expectHidden(call(groupDetail.PUT, 'PUT', visible, readOnlyMember, '', {
      name: 'Denied edit with members', asset_ids: [spare, denied],
    }));
    await expectHidden(call(members.DELETE, 'DELETE', visible, full, `/members?asset_id=${spare}`));
    const noUpdate = await createCaller(['read', 'create', 'delete']);
    expect((await call(groupDetail.PUT, 'PUT', mixed, noUpdate, '', { name: 'No update' })).status).toBe(403);
    expect(await snapshotAssetGroups()).toEqual(before);

    expect((await call(contacts.POST, 'POST', mixed, full, '/contacts', { role: 'owner', contact_name_id: contact })).status).toBe(200);
    expect((await call(contacts.DELETE, 'DELETE', mixed, full, `/contacts?contact_name_id=${contact}`)).status).toBe(200);
    const updated = await call(groupDetail.PUT, 'PUT', visible, scoped, '', { name: 'Authorized edit with members', asset_ids: [spare] });
    expect(updated.status).toBe(200);
    expect((await updated.json()).data).toMatchObject({
      name: 'Authorized edit with members', members: [{ asset_id: spare }],
    });
    expect((await call(members.DELETE, 'DELETE', visible, full, `/members?asset_id=${spare}`)).status).toBe(200);
    expect((await create('Allowed create with members', a, [spare], scoped)).status).toBe(200);
  }, 30_000);

  async function groupUpdateFixture(clientId: string, allowed: string[], denied: string, kind: 'bundle' | 'shared_workspace') {
    const trx = connection.db;
    if (!trx) throw new Error('Group authorization fixtures require a database transaction');
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = createEnterpriseAuthorizationKernel();
    onTestFinished(() => { globalThis.__algaAuthorizationKernelSingleton = previousKernel; });

    const full = await createCaller(['create', 'read', 'update']);
    const key = await createTestApiKey(trx, full.userId, tenant);
    const scoped = { ...full, apiKey: key.api_key, apiKeyId: key.api_key_id };
    await assignTeam(full.userId, allowed);
    await grantBundle(scoped, [clientId], ['read', 'update']);
    await grantBundle(scoped, [], ['update'], [], [], true);

    const assets = await table('assets').whereIn('asset_id', [...allowed, denied]).orderBy('asset_id');
    expect(assets).toHaveLength(allowed.length + 1);
    for (const asset of assets) {
      const id = asset.asset_id;
      const path = `/api/v1/assets/${id}`;
      expect(asset.client_id).toBe(clientId);
      expect((await invoke(assetItemGet, request(scoped, path), { id })).status).toBe(200);
      expect((await invoke(assetItemPut, request(scoped, path, 'PUT', { name: asset.name }), { id })).status)
        .toBe(id === denied ? 404 : 200);
    }

    const [rootRoute, detail, members, contacts] = await Promise.all([
      import('../../app/api/v1/asset-groups/route'),
      import('../../app/api/v1/asset-groups/[id]/route'),
      import('../../app/api/v1/asset-groups/[id]/members/route'),
      import('../../app/api/v1/asset-groups/[id]/contacts/route'),
    ]);
    const root = '/api/v1/asset-groups';
    const name = 'Private authorization fixture group';
    const description = 'Private authorization fixture description';
    const locationId = randomUUID();
    const locationName = 'Private authorization fixture location';
    await table('client_locations').insert({
      tenant, client_id: clientId, location_id: locationId, location_name: locationName,
      address_line1: '1 Fixture Street', city: 'Boston', country_code: 'US', country_name: 'United States', is_active: true,
    });
    const created = await invoke(rootRoute.POST, request(scoped, root, 'POST', {
      client_id: clientId, name, description, kind, location_id: locationId, asset_ids: [allowed[0]],
    }));
    expect(created.status, await created.clone().text()).toBe(200);
    const { data: { group_id: groupId } }: { data: { group_id: string } } = await created.json();
    const call = (
      handler: typeof detail.GET, method: string, id: string, caller: typeof full,
      suffix = '', body?: Record<string, unknown>,
    ) => invoke(handler, request(caller, `${root}/${id}${suffix}`, method, body), { id });
    const privateValues = [
      groupId, clientId, name, description, kind, locationId, locationName,
      ...assets.flatMap((asset) => [asset.asset_id, asset.name, asset.asset_tag, asset.serial_number]),
    ];
    return { full, scoped, groupId, call, detail, members, contacts, privateValues };
  }

  it.each(['add', 'remove'] as const)(
    'T007/T008/T018/T020 denies shared-workspace user contact %s when a current member is update-denied',
    async (operation) => {
      const { a } = await clients();
      const allowed = await createAsset(a, 'Writable workspace member');
      const denied = await createAsset(a, 'Read-only workspace member');
      const { full, scoped, groupId, call, detail, members, contacts, privateValues } =
        await groupUpdateFixture(a, [allowed], denied, 'shared_workspace');
      const [existing, proposed] = ['Existing workspace user', 'Proposed workspace user'].map((full_name) => {
        const contact_name_id = randomUUID();
        return { tenant, contact_name_id, client_id: a, full_name, email: `${contact_name_id}@example.test` };
      });
      await table('contacts').insert([existing, proposed]);
      const addUser = (id: string, caller: typeof full, contact_name_id: string) =>
        call(contacts.POST, 'POST', id, caller, '/contacts', { role: 'user', contact_name_id });
      expect((await addUser(groupId, scoped, existing.contact_name_id)).status).toBe(200);
      expect((await call(members.POST, 'POST', groupId, full, '/members', { asset_ids: [denied] })).status).toBe(200);
      expect((await call(detail.GET, 'GET', groupId, scoped)).status).toBe(200);
      expect((await table('asset_group_members').where({ group_id: groupId }).pluck('asset_id')).sort())
        .toEqual([allowed, denied].sort());

      const users = () => table('asset_group_contacts').where({ group_id: groupId, role: 'user' }).pluck('contact_name_id');
      expect(await users()).toEqual([existing.contact_name_id]);
      const mutate = (id: string, caller: typeof full) => operation === 'add'
        ? addUser(id, caller, proposed.contact_name_id)
        : call(contacts.DELETE, 'DELETE', id, caller, `/contacts?contact_name_id=${existing.contact_name_id}`);
      await expectDeniedGroupMutation((id) => mutate(id, scoped), groupId, [
        ...privateValues,
        ...[existing, proposed].flatMap(({ contact_name_id, full_name, email }) => [contact_name_id, full_name, email]),
      ]);
      expect((await mutate(groupId, full)).status).toBe(200);
      expect((await users()).sort()).toEqual(operation === 'add'
        ? [existing.contact_name_id, proposed.contact_name_id].sort()
        : []);
    },
    30_000,
  );

  it('T007/T016/T018/T020 rejects an update-denied proposed member in an otherwise writable REST batch', async () => {
    const { a } = await clients();
    const current = await createAsset(a, 'Writable current member');
    const allowed = await createAsset(a, 'Writable proposed member');
    const denied = await createAsset(a, 'Read-only proposed member');
    const { full, scoped, groupId, call, detail, members, contacts, privateValues } =
      await groupUpdateFixture(a, [current, allowed], denied, 'bundle');
    expect((await call(detail.GET, 'GET', groupId, scoped)).status).toBe(200);
    expect((await call(detail.PUT, 'PUT', groupId, scoped, '', { name: 'Writable fixture group' })).status).toBe(200);
    const owner = {
      tenant, contact_name_id: randomUUID(), client_id: a, full_name: 'Private fixture owner', email: 'fixture-owner@example.test',
    };
    await table('contacts').insert(owner);
    expect((await call(contacts.POST, 'POST', groupId, scoped, '/contacts', {
      role: 'owner', contact_name_id: owner.contact_name_id,
    })).status).toBe(200);
    const asset_ids = [allowed, denied];
    const membership = () => table('asset_group_members').where({ group_id: groupId }).orderBy('asset_id').pluck('asset_id');
    expect(await membership()).toEqual([current]);
    expect(await table('asset_group_members').whereIn('asset_id', asset_ids)).toHaveLength(0);

    const addMembers = (id: string, caller: typeof full) =>
      call(members.POST, 'POST', id, caller, '/members', { asset_ids });
    await expectDeniedGroupMutation((id) => addMembers(id, scoped), groupId, [
      ...privateValues, 'Writable fixture group', owner.contact_name_id, owner.full_name, owner.email,
    ]);
    expect(await membership()).toEqual([current]);
    expect(await table('asset_group_members').whereIn('asset_id', asset_ids)).toHaveLength(0);

    expect((await addMembers(groupId, full)).status).toBe(200);
    expect(await membership()).toEqual([current, allowed, denied].sort());
  }, 30_000);

  it('uses the schema composite relationship identity, filters denied relationship rows, and authorizes delete as target-update plus related-read', async () => {
    const { a, b } = await clients();
    const parentId = await createAsset(a, 'Parent');
    const childId = await createAsset(b, 'Denied child');
    const caller = await createCaller(['read', 'update']);
    await grantBundle(caller, [a], ['read']);
    await table('asset_relationships').insert({ tenant, parent_asset_id: parentId, child_asset_id: childId, relationship_type: 'connected_to' });
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const details = await invoke(assetItemGet, request(caller, `/api/v1/assets/${parentId}`), { id: parentId });
      const payload = await details.json();
      expect(payload.data.relationships).toEqual([]);
      expect(JSON.stringify(payload)).not.toContain(childId);
      const absent = await invoke(relationshipDelete, request(caller, `/api/v1/assets/relationships/${parentId}:${childId}`, 'DELETE'), { relationshipId: `${parentId}:${childId}` });
      expect(absent.status).toBe(404);
      expect(await table('asset_relationships').where({ tenant, parent_asset_id: parentId, child_asset_id: childId })).toHaveLength(1);
      const otherChildId = randomUUID();
      const unauthorizedPair = await invoke(relationshipDelete, request(caller, `/api/v1/assets/relationships/${parentId}:${otherChildId}`, 'DELETE'), { relationshipId: `${parentId}:${otherChildId}` });
      expect(unauthorizedPair.status).toBe(404);
      const associationId = randomUUID();
      const missingDocumentAssociation = await invoke(documentAssociationDelete, request(caller, `/api/v1/assets/documents/${associationId}`, 'DELETE'), { associationId });
      expect(missingDocumentAssociation.status).toBe(404);
    } finally { globalThis.__algaAuthorizationKernelSingleton = previousKernel; }
  }, 180_000);

  it('persists authorized relationship create/delete on the migrated composite-key table and returns 404 for a missing tenant-scoped pair', async () => {
    const { a } = await clients();
    const parentId = await createAsset(a, 'Relationship parent');
    const childId = await createAsset(a, 'Relationship child');
    const caller = await createCaller(['read', 'update']);
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const { POST: relationshipPost } = await import('../../app/api/v1/assets/[id]/relationships/route');
      const created = await invoke(relationshipPost, request(caller, `/api/v1/assets/${parentId}/relationships`, 'POST', { related_asset_id: childId, relationship_type: 'connected_to' }), { id: parentId });
      expect(created.status).toBe(201);
      const createdBody = await created.json();
      expect(createdBody.data.parent_asset_id).toBe(parentId);
      expect(createdBody.data.child_asset_id).toBe(childId);
      expect(createdBody.data.asset_id).toBe(parentId);
      expect(createdBody.data.related_asset_id).toBe(childId);
      expect(await table('asset_relationships').where({ tenant, parent_asset_id: parentId, child_asset_id: childId })).toHaveLength(1);
      const identity = `${parentId}:${childId}`;
      const deleted = await invoke(relationshipDelete, request(caller, `/api/v1/assets/relationships/${identity}`, 'DELETE'), { relationshipId: identity });
      expect(deleted.status).toBe(204);
      expect(await table('asset_relationships').where({ tenant, parent_asset_id: parentId, child_asset_id: childId })).toHaveLength(0);
      const missId = randomUUID();
      const missing = await invoke(relationshipDelete, request(caller, `/api/v1/assets/relationships/${missId}:${childId}`, 'DELETE'), { relationshipId: `${missId}:${childId}` });
      expect(missing.status).toBe(404);

      // The same composite identity exists under another tenant. It must be a
      // tenant-scoped miss to this API key, with the foreign row untouched.
      const foreignTenant = randomUUID();
      const foreignClient = randomUUID();
      const foreignParent = randomUUID();
      const foreignChild = randomUUID();
      const tenantColumns = await schema('tenants').columnInfo();
      const foreignTenantRow: Record<string, unknown> = {
        tenant: foreignTenant,
        email: `${foreignTenant}@example.test`,
        ...(tenantColumns.company_name ? { company_name: 'Foreign asset scope' } : { client_name: 'Foreign asset scope' }),
        ...(tenantColumns.product_code ? { product_code: 'psa' } : {}),
      };
      await tenantDb(db, '__asset_authz_foreign__').unscoped('tenants', 'create foreign asset authorization fixture').insert(foreignTenantRow);
      try {
        await tenantDb(db, foreignTenant).table('clients').insert({ tenant: foreignTenant, client_id: foreignClient, client_name: 'Foreign client' });
        const foreignAsset = (assetId: string, name: string) => ({
          tenant: foreignTenant, asset_id: assetId, asset_tag: `FOREIGN-${assetId}`, serial_number: `FOREIGN-${assetId}`,
          name, status: 'active', asset_type: 'workstation', client_id: foreignClient,
        });
        await insertTestAssets(db, [
          foreignAsset(foreignParent, 'Foreign parent'), foreignAsset(foreignChild, 'Foreign child'),
        ]);
        await tenantDb(db, foreignTenant).table('asset_relationships').insert({
          tenant: foreignTenant, parent_asset_id: foreignParent, child_asset_id: foreignChild, relationship_type: 'foreign',
        });
        const foreignMiss = await invoke(relationshipDelete, request(caller, `/api/v1/assets/relationships/${foreignParent}:${foreignChild}`, 'DELETE'), { relationshipId: `${foreignParent}:${foreignChild}` });
        expect(foreignMiss.status).toBe(404);
        expect(await tenantDb(db, foreignTenant).table('asset_relationships').where({ parent_asset_id: foreignParent, child_asset_id: foreignChild })).toHaveLength(1);
      } finally {
        await tenantDb(db, foreignTenant).table('asset_relationships').where({ parent_asset_id: foreignParent }).del().catch(() => undefined);
        await tenantDb(db, foreignTenant).table('assets').whereIn('asset_id', [foreignParent, foreignChild]).del().catch(() => undefined);
        await tenantDb(db, foreignTenant).table('clients').where({ client_id: foreignClient }).del().catch(() => undefined);
        await tenantDb(db, '__asset_authz_foreign__').unscoped('tenants', 'remove foreign asset authorization fixture').where({ tenant: foreignTenant }).del().catch(() => undefined);
      }
    } finally { globalThis.__algaAuthorizationKernelSingleton = previousKernel; }
  }, 180_000);

  it('rejects target-client moves and mixed-scope bulk updates without partial writes', async () => {
    const { a, b } = await clients();
    const firstId = await createAsset(a, 'First');
    const secondId = await createAsset(b, 'Second');
    const caller = await createCaller(['update']);
    await grantBundle(caller, [a], ['update']);
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const inScopeUpdate = await invoke(assetItemPut, request(caller, `/api/v1/assets/${firstId}`, 'PUT', { name: 'In scope update' }), { id: firstId });
      expect(inScopeUpdate.status, JSON.stringify(await inScopeUpdate.clone().json())).toBe(200);
      await table('assets').where({ tenant, asset_id: firstId }).update({ name: 'First' });
      const move = await invoke(assetItemPut, request(caller, `/api/v1/assets/${firstId}`, 'PUT', { client_id: b }), { id: firstId });
      expect(move.status).toBe(404);
      expect((await table('assets').where({ tenant, asset_id: firstId }).first()).client_id).toBe(a);
      const deniedBulk = await invoke(bulkUpdate, request(caller, '/api/v1/assets/bulk-update', 'PUT', { assets: [firstId, secondId].map((asset_id) => ({ asset_id, data: { name: 'Bulk changed' } })) }));
      expect(deniedBulk.status).toBe(404);
      const unchanged = await table('assets').where({ tenant }).whereIn('asset_id', [firstId, secondId]).select('name');
      expect(unchanged.map((row: any) => row.name).sort()).toEqual(['First', 'Second']);
    } finally { globalThis.__algaAuthorizationKernelSingleton = previousKernel; }
  }, 180_000);

  it('keeps read redactions and update scope independent for single and bulk writes', async () => {
    const { a, b } = await clients();
    const allowedId = await createAsset(a, 'Allowed');
    const deniedId = await createAsset(b, 'Read only');
    const caller = await createCaller(['read', 'update']);
    await grantBundle(caller, [a, b], ['read'], ['assets.serial_number']);
    await grantBundle(caller, [a], ['update']);
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const updated = await invoke(assetItemPut, request(caller, `/api/v1/assets/${allowedId}`, 'PUT', { name: 'Changed' }), { id: allowedId });
      expect(updated.status).toBe(200);
      const data = (await updated.json()).data;
      expect(data).toMatchObject({ asset_id: allowedId, name: 'Changed' });
      expect(data).not.toHaveProperty('serial_number');
      const denied = await invoke(assetItemPut, request(caller, `/api/v1/assets/${deniedId}`, 'PUT', { name: 'Unauthorized' }), { id: deniedId });
      expect(denied.status).toBe(404);
      const move = await invoke(assetItemPut, request(caller, `/api/v1/assets/${allowedId}`, 'PUT', { client_id: b }), { id: allowedId });
      expect(move.status).toBe(404);
      expect((await table('assets').where({ asset_id: allowedId }).first()).client_id).toBe(a);
      const bulk = await invoke(bulkUpdate, request(caller, '/api/v1/assets/bulk-update', 'PUT', {
        assets: [allowedId, deniedId].map(asset_id => ({ asset_id, data: { name: 'Unauthorized batch' } })),
      }));
      expect(bulk.status).toBe(404);
      expect((await table('assets').whereIn('asset_id', [allowedId, deniedId]).orderBy('name').pluck('name'))).toEqual(['Changed', 'Read only']);
    } finally { globalThis.__algaAuthorizationKernelSingleton = previousKernel; }
  }, 180_000);
});
